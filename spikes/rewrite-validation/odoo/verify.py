from datetime import datetime, timedelta
from secrets import token_urlsafe
from xmlrpc.client import Fault, ServerProxy
from odoo import api, SUPERUSER_ID

import os
url = "http://127.0.0.1:" + os.environ["PROOF_HTTP_PORT"] + "/xmlrpc/2/"
common = ServerProxy(url + "common")
objects = ServerProxy(url + "object")
db = env.cr.dbname
admin = api.Environment(env.cr, SUPERUSER_ID, {})
model = admin["ir.model"].create({"name": "Sandbox shipment", "model": "x_lk_shipment"})
name = model.model
group = admin["res.groups"].create({"name": "Sandbox shipment reader"})
admin["ir.model.access"].create({"name": "read shipments", "model_id": model.id, "group_id": group.id, "perm_read": True, "perm_write": False, "perm_create": False, "perm_unlink": False})
admin["ir.rule"].create({"name": "only allowed shipment", "model_id": model.id, "groups": [(6, 0, [group.id])], "domain_force": "[('x_name','=','VISIBLE')]"})
reader = admin["res.users"].with_context(no_reset_password=True).create({"login": "sandbox_reader", "name": "Sandbox Reader", "password": token_urlsafe(32), "groups_id": [(6,0,[admin.ref("base.group_user").id,group.id])]})
visible, hidden = admin[name].create([{"x_name":"VISIBLE"},{"x_name":"HIDDEN"}])
key = admin["res.users.apikeys"].with_user(reader)._generate("rpc", "sandbox", datetime.now()+timedelta(hours=1))
env.cr.commit()
env.registry.signal_changes()
version=common.version()["server_version"]
uid=common.authenticate(db, reader.login, key, {})
assert uid==reader.id
def rpc(method,args,kwargs=None):
    return objects.execute_kw(db, uid, key, name, method,args,kwargs or {})
def fields():
    return rpc("fields_get",[],{"attributes":["type","string","required","relation"]})
before=fields()
assert "x_name" in before and "x_lk_note" not in before
assert rpc("search_read",[[]],{"fields":["x_name"]}) == [{"id":visible.id,"x_name":"VISIBLE"}]
def denied(method,args):
    try: rpc(method,args)
    except Fault as f:
        assert f.faultCode == 4, f.faultCode
        return
    raise AssertionError(f"unexpected permission: {method}")
denied("read",[[hidden.id],["x_name"]])
denied("write",[[visible.id],{"x_name":"ALTERED"}])
admin["ir.model.fields"].create({"model_id":model.id,"name":"x_lk_note","field_description":"Sandbox note","ttype":"char"})
env.cr.commit()
env.registry.signal_changes()
after=fields()
assert after.keys()-before.keys()=={"x_lk_note"}
assert after["x_lk_note"]["type"]=="char"
assert rpc("search_read",[[]],{"fields":["x_name","x_lk_note"]})[0]["x_lk_note"] is False
assert rpc("read",[[visible.id],["x_name"]])[0]["x_name"]=="VISIBLE"
print(f"PASS Odoo {version}: RPC key authenticated; model fields discovered; 1/2 rows visible; hidden row read and allowed row write denied; new field diff exact; old projection and new projection both usable.")
