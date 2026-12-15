# Read-only: prints the translations of the pricing-page video lines (run in /root/billing).
import importlib.util
spec = importlib.util.spec_from_file_location('ld', 'languages_data.py'); ld = importlib.util.module_from_spec(spec); spec.loader.exec_module(ld)
KEYS = ['Videos up to 1 minute, 720p', 'Videos up to 5 minutes, 1080p', 'Videos up to 10 minutes, 1080p']
for lang, d in ld.DATA.items():
    pairs = d.get('pairs', {}) if isinstance(d, dict) else {}
    print(lang, ' | '.join(repr(pairs.get(k)) for k in KEYS))
