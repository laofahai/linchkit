"""Create disposable records and a read-only integration user in this probe's database."""
import os

tag = env["res.partner.category"].create({"name": "Pending review"})
group = env["res.groups"].create({"name": "Probe tag reader"})
model = env["ir.model"]._get("res.partner.category")
env["ir.model.access"].create({
    "name": "Probe read tags", "model_id": model.id, "group_id": group.id,
    "perm_read": True, "perm_create": False, "perm_write": False, "perm_unlink": False,
})
reader = env["res.users"].with_context(no_reset_password=True).create({
    "name": "Probe reader", "login": "local_reader",
    "password": os.environ["LINCHKIT_ODOO_API_KEY"], "groups_id": [(6, 0, [group.id])],
})
env["ir.rule"].create({
    "name": "Probe tag visibility", "model_id": model.id, "groups": [(6, 0, [group.id])],
    "domain_force": repr([("id", "=", tag.id)]),
})
assert tag.with_user(reader).has_access("read"), "Fixture reader must have read access"
assert not tag.with_user(reader).has_access("write"), "Fixture reader must have read-only access"
env.cr.commit()
print(f"LK_RECORD={tag.id}")
