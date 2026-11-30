import os
from pathlib import Path
from odoo.tests import tagged
from odoo.exceptions import UserError
from odoo.addons.luyun_transport.tests.common import TransportTestCase
from odoo.addons.luyun_transport.tests import test_shipment_dispatch_delivery as fixtures

def classify_dispatch(reply, facts=None):
    if reply.get("type") == "ir.actions.act_window" and reply.get("res_model") == "transport.dispatch.confirm.wizard":
        return "awaiting_confirmation"
    if reply.get("type") == "ir.actions.act_window_close" and facts and facts[0] == "dispatched" and facts[1] and facts[2] and all(v == "dispatched" for v in facts[2]):
        return "verified_dispatched"
    return "unverified"

@tagged('post_install','-at_install','lk_probe')
class TestDispatchProbe(TransportTestCase):
    def test_business_result(self):
        shipment=fixtures.TestShipmentDispatch._create_dispatched_ready_shipment(self)
        lines=shipment.shipment_line_ids
        def facts():
            self.env.invalidate_all()
            return (shipment.overall_status, bool(shipment.actual_departure_time), tuple(lines.mapped('transport_status')))
        initial=facts()
        opening=shipment.action_start_transport()
        self.assertEqual(opening['res_model'],'transport.dispatch.confirm.wizard')
        self.assertEqual(classify_dispatch(opening, facts()), "awaiting_confirmation")
        self.assertEqual(initial,facts())
        self.assertFalse(initial[1])
        empty=self._create_shipment(with_line=False)
        w=self.env[opening['res_model']].create({'shipment_id':empty.id})
        old=empty.overall_status
        with self.assertRaises(UserError), self.env.cr.savepoint():
            w.action_confirm()
        self.env.invalidate_all()
        self.assertEqual(empty.overall_status,old)
        self.assertFalse(empty.actual_departure_time)
        carrier=self.env['luyun_transport_capacity.carrier'].create({
            'name':'Dispatch probe carrier','mobile':'13900009391','certification_status':'verified','skip_contract_check':True,
        })
        lines.write({'operation_type_id':self.env.ref('luyun_transport.operation_type_outsourced').id})
        shipment.write({'carrier_id':carrier.id})
        w=self.env[opening['res_model']].create({'shipment_id':shipment.id})
        result=w.action_confirm()
        self.assertEqual(result['type'],'ir.actions.act_window_close')
        done=facts()
        self.assertEqual(classify_dispatch(result), "unverified")
        self.assertEqual(classify_dispatch(result, done), "verified_dispatched")
        self.assertTrue(done[1]);self.assertEqual(set(done[2]),{'dispatched'})
        with self.assertRaises(UserError),self.env.cr.savepoint():
            w.action_confirm()
        self.assertEqual(facts(),done)
        Path(os.environ['LK_RESULT']).write_text(f'opening={opening["type"]}; unchanged={initial}; empty_rejected=True; confirmation={result["type"]}; final={done}; duplicate_rejected=True')
