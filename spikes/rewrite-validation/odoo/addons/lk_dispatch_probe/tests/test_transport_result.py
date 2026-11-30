import json
import os
from pathlib import Path

from odoo.exceptions import UserError
from odoo.tests import tagged

from odoo.addons.luyun_transport.tests.common import TransportTestCase
from odoo.addons.luyun_transport.tests.test_shipment_dispatch_delivery import TestShipmentDispatch


@tagged("post_install", "-at_install", "lk_real_transport")
class TestRealTransportResult(TransportTestCase):
    def _create_plan(self, **overrides):
        overrides.setdefault("currency_id", self.env.company.currency_id.id)
        return super()._create_plan(**overrides)

    def test_dispatch_preserves_facts_until_confirmed(self):
        shipment = TestShipmentDispatch._create_dispatched_ready_shipment(self)
        lines = shipment.shipment_line_ids
        operation_type = self.env.ref("luyun_transport.operation_type_outsourced")
        lines.write({"operation_type_id": operation_type.id})
        wizard = self.env["transport.dispatch.confirm.wizard"]

        def snapshot():
            self.env.invalidate_all()
            row = shipment.read(
                [
                    "name",
                    "overall_status",
                    "actual_departure_time",
                    "op_requires_driver",
                    "op_requires_carrier",
                    "op_requires_vehicle",
                    "driver_id",
                    "carrier_id",
                    "tractor_id",
                ]
            )[0]
            row["lines"] = lines.read(["transport_status"])
            return row

        before = snapshot()
        self.assertEqual(before["overall_status"], "allocated")
        self.assertFalse(before["actual_departure_time"])
        self.assertTrue(before["op_requires_carrier"])
        self.assertFalse(before["carrier_id"])
        opening = shipment.action_start_transport()
        self.assertEqual(opening["type"], "ir.actions.act_window")
        self.assertEqual(opening["res_model"], wizard._name)
        self.assertEqual(snapshot(), before)

        confirm = wizard.create({"shipment_id": shipment.id})
        with self.assertRaisesRegex(UserError, "承运商"), self.env.cr.savepoint():
            confirm.action_confirm()
        blocked = snapshot()
        self.assertEqual(blocked, before)

        shipment.write({
            "carrier_id": self.env.ref("luyun_transport_capacity.carrier_xinda").id,
            "driver_id": self.env.ref("luyun_transport_capacity.driver_wangwu").id,
            "tractor_id": self.env.ref("luyun_transport_capacity.vehicle_truck_96m_flatbed").id,
        })
        self.assertFalse(shipment._collect_required_capacity_blockers())
        self.assertEqual(confirm.action_confirm()["type"], "ir.actions.act_window_close")
        after = snapshot()
        self.assertEqual(after["overall_status"], "dispatched")
        self.assertTrue(after["actual_departure_time"])
        self.assertTrue(after["lines"])
        self.assertTrue(all(line["transport_status"] == "dispatched" for line in after["lines"]))

        with self.assertRaises(UserError), self.env.cr.savepoint():
            confirm.action_confirm()
        self.assertEqual(snapshot(), after)
        Path(os.environ["LK_RESULT"]).write_text(
            json.dumps(
                {
                    "opening": "awaiting_confirmation",
                    "blocker": "missing_carrier",
                    "confirmation": "verified_dispatched",
                    "duplicate_rejected": True,
                    "before": before,
                    "blocked": blocked,
                    "after": after,
                },
                ensure_ascii=False,
                default=str,
            ),
            encoding="utf-8",
        )
