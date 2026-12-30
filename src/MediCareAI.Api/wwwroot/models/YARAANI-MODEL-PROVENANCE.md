# Yaraani Original 3D Character Asset Provenance

- **Asset Path:** `src/MediCareAI.Api/wwwroot/models/yaraani-character.glb`
- **Format:** glTF 2.0 Binary (`.glb`), self-hosted directly from ASP.NET Core `wwwroot` (`Content-Type: model/gltf-binary`, zero external CDNs).
- **Authoring Source:** `scripts/generate_yaraani_glb.py` (original Python 3 + NumPy parametric sculptural mesh & hierarchical rig generator — zero third-party meshes, zero downloaded asset packs, zero commercial character copies).
- **License & Ownership:** Original project asset authored specifically for Yaraani (`يرعاني` / `MediCareAI`), covered under the repository's own license.

## Final Verified Asset Metrics (P15-B v2)

| Metric | Value |
| :--- | :--- |
| Binary Size | `1,313,068` bytes (`1,282.3 KB`, well under the `3 MB` budget) |
| Hierarchical Rig Nodes | `50` named articulation & structural nodes (`YaraaniRoot`, `BodyGroup`, `HeadGroup`, `FaceVisor`, `ChestCrest`, `HoverHalo`, `ShoulderL/R`, `ElbowL/R`, `HandL/R`, `FingersL/R`, `ThumbL/R`, `EarRingL/R`, `WristRingL/R`, etc.) |
| Distinct Sculpted Meshes | `39` meshes |
| PBR Materials | `7` (`YaraaniPearlCeramic`, `YaraaniSatinTeal`, `YaraaniDeepNavy`, `YaraaniSatinSilver`, `YaraaniVisorScreen`, `YaraaniStatusGlow`, `YaraaniCrestGlow`) |
| Vertices / Triangles | `23,305` vertices / `44,360` triangles |
| Geometry Verification | Every closed shell is verified for positive signed volume (guaranteed outward CCW triangle winding and seam-welded area-weighted smooth normals); rounded-pill `FaceVisor` & `VisorBezel` verified for outward `+Z` normals and upright UV coordinates |

## Reproducible Regeneration

```bash
python scripts/generate_yaraani_glb.py
```

The script deterministically regenerates `src/MediCareAI.Api/wwwroot/models/yaraani-character.glb` and asserts the `< 3 MB` size budget and outward visor normal orientation.
