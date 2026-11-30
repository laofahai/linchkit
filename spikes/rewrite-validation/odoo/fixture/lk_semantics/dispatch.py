from odoo import models, fields
from odoo.exceptions import UserError

class Shipment(models.Model):
    _name = 'lk.proof.shipment'
    _description = 'Synthetic shipment'
    name = fields.Char(required=True)
    ready = fields.Boolean()
    state = fields.Selection([('allocated','Allocated'),('dispatched','Dispatched')],default='allocated')
    actual_departure_time = fields.Datetime()

    def action_start_transport(self):
        self.ensure_one()
        return {'type':'ir.actions.act_window','res_model':'lk.proof.dispatch','target':'new','context':{'default_shipment_id':self.id}}

class Confirm(models.TransientModel):
    _name = 'lk.proof.dispatch'
    _description = 'Synthetic dispatch confirmation'
    shipment_id = fields.Many2one('lk.proof.shipment',required=True)
    def action_confirm(self):
        self.ensure_one()
        shipment=self.shipment_id
        if not shipment.ready or shipment.state != 'allocated':
            raise UserError('Dispatch conditions not met')
        shipment.write({'state':'dispatched','actual_departure_time':fields.Datetime.now()})
        return {'type':'ir.actions.act_window_close'}
