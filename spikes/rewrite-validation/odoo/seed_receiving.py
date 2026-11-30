"""Seed two supplier groups and scoped read-only Odoo identities in the isolated fixture."""
import json
import os

tags = env["res.partner.category"].create([
    {"name": "进口供应商"}, {"name": "本地供应商"}, {"name": "区域配送中心"},
])
model = env["ir.model"]._get("res.partner.category")
for login, key in [("warehouse", "LINCHKIT_ODOO_API_KEY"), ("supervisor", "LK_RECEIVING_REVIEWER_KEY")]:
    group = env["res.groups"].create({"name": login})
    env["ir.model.access"].create({
        "name": login, "model_id": model.id, "group_id": group.id, "perm_read": True,
        "perm_create": False, "perm_write": False, "perm_unlink": False,
    })
    env["ir.rule"].create({
        "name": login, "model_id": model.id, "groups": [(6, 0, [group.id])],
        "domain_force": repr([("id", "in", tags.ids)]),
    })
    user = env["res.users"].with_context(no_reset_password=True).create({
        "name": login, "login": login, "password": os.environ[key],
        "groups_id": [(6, 0, [group.id])],
    })
    assert tags.with_user(user).has_access("read")
env.cr.commit()
print("LK_RECEIVING_IDS=" + json.dumps(tags.ids))
