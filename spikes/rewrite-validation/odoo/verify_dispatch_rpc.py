from xmlrpc.client import ServerProxy,Fault
from secrets import token_urlsafe
from datetime import datetime,timedelta
import os
from odoo import api,SUPERUSER_ID
admin=api.Environment(env.cr,SUPERUSER_ID,{})
group=admin['res.groups'].create({'name':'Fixture dispatchers'})
for target in ['lk.proof.shipment','lk.proof.dispatch']:
    admin['ir.model.access'].create({'name':'fixture '+target,'model_id':admin['ir.model']._get_id(target),'group_id':group.id,'perm_read':True,'perm_create':True,'perm_write':True})
user=admin['res.users'].with_context(no_reset_password=True).create({'name':'Fixture','login':'operator','password':token_urlsafe(),'groups_id':[(6,0,[group.id,admin.ref('base.group_user').id])]})
key=admin['res.users.apikeys'].with_user(user)._generate('rpc','fixture',datetime.now()+timedelta(hours=1))
ship=admin['lk.proof.shipment'].create({'name':'Synthetic shipment'})
env.cr.commit(); env.registry.signal_changes()
url='http://127.0.0.1:'+os.environ['PROOF_HTTP_PORT']+'/xmlrpc/2/'
db=env.cr.dbname
uid=ServerProxy(url+'common').authenticate(db,'operator',key,{})
assert uid==user.id
rpc=ServerProxy(url+'object')
def call(model,method,args):
    return rpc.execute_kw(db,uid,key,model,method,args)
def read():
    return call(ship._name,'read',[[ship.id],['state','actual_departure_time']])[0]
def classify(reply, row=None):
    if reply.get('type')=='ir.actions.act_window' and reply.get('res_model')=='lk.proof.dispatch':
        return 'awaiting_confirmation'
    if row and row['id']==ship.id and row['state']=='dispatched' and row['actual_departure_time']:
        return 'observed_dispatched'
    return 'unverified'
before=read()
opening=call(ship._name,'action_start_transport',[[ship.id]])
assert classify(opening,read())=='awaiting_confirmation' and read()==before
wizard=call(opening['res_model'],'create',[{'shipment_id':ship.id}])
def confirm():return call(opening['res_model'],'action_confirm',[[wizard]])
def rejected():
    try:confirm()
    except Fault as e: assert e.faultCode==2
    else:raise AssertionError('expected user error')
rejected();assert read()==before
call(ship._name,'write',[[ship.id],{'ready':True}])
reply=confirm();assert reply['type']=='ir.actions.act_window_close'
assert classify(reply)=='unverified'
after=read();assert classify(reply,after)=='observed_dispatched'
rejected();assert read()==after
print('PASS XML-RPC synthetic Odoo dispatch: opening -> awaiting; blocked confirmation -> unchanged; close alone -> unverified; state + timestamp -> observed dispatched; repeated confirmation -> rejected and unchanged.')
