"""Copy the test seed XML with profile and contact risk values aligned.

The actual module and its risk validation stay mounted read-only. Running this
script only produces fixture data in a separate output file.
"""

import argparse
from pathlib import Path
from xml.etree import ElementTree


PROFILE_MODELS = {"luyun_transport_capacity.carrier", "luyun_transport_capacity.driver"}


def parse_xml(path: Path):
    parser = ElementTree.XMLParser(target=ElementTree.TreeBuilder(insert_comments=True))
    return ElementTree.parse(path, parser=parser)


def copy_fixture(module: Path, output: Path) -> list[str]:
    data = module / "data"
    profiles = parse_xml(data / "demo_master_data.xml")
    risks = {}
    for profile in profiles.findall(".//record"):
        if profile.get("model") not in PROFILE_MODELS:
            continue
        partner = profile.find("field[@name='partner_id']")
        risk = profile.find("field[@name='risk_level']")
        if partner is None or not partner.get("ref") or risk is None or not risk.text:
            continue
        ref = partner.get("ref").removeprefix("luyun_transport_capacity.")
        level = risk.text.strip()
        if risks.setdefault(ref, level) != level:
            raise ValueError(f"Fixture profiles disagree on the linked contact risk for {ref}")

    partners = parse_xml(data / "capacity_partners_data.xml")
    remaining = set(risks)
    adjustments = []
    for contact in partners.findall(".//record[@model='res.partner']"):
        ref = contact.get("id")
        if ref not in risks:
            continue
        remaining.remove(ref)
        existing = contact.find("field[@name='risk_level']")
        if existing is not None:
            if existing.text != risks[ref]:
                raise ValueError(f"Fixture contact {ref} already declares conflicting risk")
        elif risks[ref] != "low":
            ElementTree.SubElement(contact, "field", {"name": "risk_level"}).text = risks[ref]
            adjustments.append(ref)
    if remaining:
        raise ValueError(f"Missing fixture contacts: {', '.join(sorted(remaining))}")
    ElementTree.indent(partners, space="    ")
    partners.write(output, encoding="utf-8", xml_declaration=True)
    return adjustments


if __name__ == "__main__":
    command = argparse.ArgumentParser(description=__doc__)
    command.add_argument("capacity_module", type=Path)
    command.add_argument("output", type=Path)
    args = command.parse_args()
    changed = copy_fixture(args.capacity_module, args.output)
    print(f"Aligned contact risk for {len(changed)} fixture profile(s)")
