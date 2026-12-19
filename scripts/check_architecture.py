"""Automated Clean Architecture dependency boundary check for MediCareAI backend layers."""
import re
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"

EXPECTED_PROJECT_REFS = {
    "MediCareAI.Domain": set(),
    "MediCareAI.Application": {"MediCareAI.Domain"},
    "MediCareAI.Infrastructure": {"MediCareAI.Domain", "MediCareAI.Application"},
    "MediCareAI.Api": {"MediCareAI.Domain", "MediCareAI.Application", "MediCareAI.Infrastructure"},
}

FORBIDDEN_PACKAGE_REFS = {
    "MediCareAI.Domain": {"*"},
    "MediCareAI.Application": {"*"},
    "MediCareAI.Api": {"Microsoft.Data.Sqlite", "MQTTnet.Server"},
}

FORBIDDEN_USING_PREFIXES = {
    "MediCareAI.Domain": (
        "MediCareAI.Application",
        "MediCareAI.Infrastructure",
        "MediCareAI.Api",
        "Microsoft.AspNetCore",
        "Microsoft.Data.Sqlite",
        "MQTTnet",
    ),
    "MediCareAI.Application": (
        "MediCareAI.Infrastructure",
        "MediCareAI.Api",
        "Microsoft.AspNetCore",
        "Microsoft.Data.Sqlite",
        "MQTTnet",
    ),
    "MediCareAI.Infrastructure": (
        "MediCareAI.Api",
        "Microsoft.AspNetCore",
    ),
}

USING_RE = re.compile(r"^\s*using\s+([A-Za-z0-9_.]+)\s*;", re.MULTILINE)


def parse_csproj(project_name):
    csproj = SRC / project_name / f"{project_name}.csproj"
    assert csproj.is_file(), f"Missing project file: {csproj}"
    tree = ET.parse(csproj)
    root = tree.getroot()

    proj_refs = set()
    for elem in root.findall(".//ProjectReference"):
        include = elem.attrib.get("Include", "")
        ref_name = Path(include.replace("\\", "/")).stem
        proj_refs.add(ref_name)

    pkg_refs = {elem.attrib.get("Include", "") for elem in root.findall(".//PackageReference")}
    return proj_refs, pkg_refs


def main():
    for project_name, expected_refs in EXPECTED_PROJECT_REFS.items():
        actual_refs, pkg_refs = parse_csproj(project_name)
        assert actual_refs == expected_refs, (
            f"{project_name} ProjectReference mismatch: actual={sorted(actual_refs)}, expected={sorted(expected_refs)}"
        )

        forbidden_pkgs = FORBIDDEN_PACKAGE_REFS.get(project_name, set())
        if "*" in forbidden_pkgs:
            assert not pkg_refs, f"{project_name} must not have NuGet PackageReferences, found: {sorted(pkg_refs)}"
        else:
            overlap = pkg_refs & forbidden_pkgs
            assert not overlap, f"{project_name} must not directly reference packages: {sorted(overlap)}"

    for project_name, forbidden_prefixes in FORBIDDEN_USING_PREFIXES.items():
        proj_dir = SRC / project_name
        cs_files = [p for p in proj_dir.rglob("*.cs") if "obj" not in p.parts and "bin" not in p.parts]
        assert cs_files, f"No C# files found in {project_name}"
        for cs_file in cs_files:
            content = cs_file.read_text(encoding="utf-8")
            for match in USING_RE.finditer(content):
                ns = match.group(1)
                for prefix in forbidden_prefixes:
                    assert not (ns == prefix or ns.startswith(prefix + ".")), (
                        f"Architecture boundary violation in {cs_file.relative_to(ROOT)}: forbidden 'using {ns};'"
                    )

    print("PASS: Clean Architecture layer boundaries verified (Domain -> Application -> Infrastructure -> Api)")


if __name__ == "__main__":
    main()
