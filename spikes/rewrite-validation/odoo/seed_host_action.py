"""Create synthetic target/control records and separately scoped Odoo users."""
import json
import os

model = env["ir.model"]._get("res.partner.category")
tags = env["res.partner.category"].create([
    {"name": "旧渠道客户 · 停用分类"},
    {"name": "现有渠道客户 · 保留分类"},
    {"name": "季节活动客户 · 可试归档"},
])

def make_user(login, password, writable):
    group = env["res.groups"].create({"name": login})
    env["ir.model.access"].create({
        "name": login, "model_id": model.id, "group_id": group.id,
        "perm_read": True, "perm_create": False, "perm_write": writable, "perm_unlink": False,
    })
    env["ir.rule"].create({
        "name": login, "model_id": model.id, "groups": [(6, 0, [group.id])],
        "domain_force": repr([("id", "in", tags.ids)]),
    })
    user = env["res.users"].with_context(no_reset_password=True).create({
        "name": login, "login": login, "password": password, "groups_id": [(6, 0, [group.id])],
    })
    assert tags.with_user(user).has_access("read")
    assert tags.with_user(user).has_access("write") == writable
    return user

make_user("local_reader", os.environ["LINCHKIT_ODOO_API_KEY"], False)
writer = make_user("local_editor", os.environ["LK_ARCHIVE_EDITOR_KEY"], True)
env.cr.commit()
print("LK_ARCHIVE_FIXTURE=" + json.dumps({"ids": tags.ids, "editorUid": writer.id}))
