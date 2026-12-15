#!/usr/bin/env python3
"""Run inside the remotion-mcp container: makes the real Studio clips for the promo through Studio's own MCP tools.
A throwaway LiteLLM customer pays the AI parts (max $1), deleted at the end. Prints results as JSON."""
import json, os, sys, time, urllib.request
MCP = 'http://127.0.0.1:%s/mcp' % os.environ.get('PORT', '3700')
SECRET = os.environ['MCP_SHARED_SECRET']
LL = os.environ['LITELLM_URL'].rstrip('/'); ADMIN = os.environ.get('LITELLM_ADMIN_KEY') or os.environ['LITELLM_CUSTOMER_KEY']
UID = 'promo-demo-1215'
HERE = os.path.dirname(os.path.abspath(__file__))

def http(url, body=None, headers={}, method=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, headers={'content-type': 'application/json', **headers}, method=method)
    with urllib.request.urlopen(req, timeout=900) as r: return r.read().decode()
def ll(path, body=None, method=None): return http(LL + path, body, {'Authorization': 'Bearer ' + ADMIN}, method)
def tool(name, args):
    raw = http(MCP, {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': name, 'arguments': args}},
               {'accept': 'application/json, text/event-stream', 'x-api-key': SECRET, 'x-user-id': UID, 'mcp-protocol-version': '2025-06-18'})
    for line in raw.splitlines():
        if line.startswith('data:'): raw = line[5:]; break
    r = json.loads(raw)['result']
    txt = r['content'][0]['text']
    try: out = json.loads(txt)
    except Exception: out = {'text': txt}
    if r.get('isError'): raise SystemExit(f'{name} failed: {txt}')
    return out
def done(r):
    while r.get('state') not in (None, 'done'):
        if r.get('state') in ('failed', 'cancelled'): raise SystemExit(json.dumps(r))
        r = tool('job_status', {'job_id': r['job_id'], 'wait_seconds': 120})
    return r.get('result', r)

step = sys.argv[1]
if step == 'customer':
    print(ll('/customer/new', {'user_id': UID, 'max_budget': 1.0}))
elif step == 'delete':
    print(ll('/customer/delete', {'user_ids': [UID]}))
elif step == 'fix':
    print(ll('/customer/update', {'user_id': UID, 'max_budget': 1.0, 'models': []}))
elif step == 'info':
    print(ll('/customer/info?end_user_id=' + UID))
elif step == 'make':
    import glob
    PUB = os.environ.get('PUBLIC_BASE_URL', '').rstrip('/')
    mp = os.path.join(HERE, 'made.json')
    res = json.load(open(mp)) if os.path.exists(mp) else {}
    def save(): json.dump(res, open(mp, 'w'), indent=1)
    def fix(): ll('/customer/update', {'user_id': UID, 'max_budget': 1.0, 'models': []})
    old = sorted(glob.glob(os.path.join(os.environ.get('DATA_DIR', '/data/remotion'), 'users', '*', 'media', 'img-*.webp')))
    hashes = {p.split('/')[-3] for p in old}
    if 'pics' not in res and len(old) >= 3 and os.environ.get('PIC_HASH') in hashes:
        res['pics'] = [f"{PUB}/files/{os.environ['PIC_HASH']}/media/{os.path.basename(p)}" for p in old if p.split('/')[-3] == os.environ['PIC_HASH']][:3]
    imgs = [
        'Close-up of a barista pouring latte art into a white ceramic cup, cozy small coffee shop, warm morning sunlight through the window, shallow depth of field, photorealistic, no text',
        'Fresh golden croissants and an espresso cup on a wooden counter in a small coffee shop, soft morning light, steam rising, photorealistic, no text',
        'Two young friends laughing with coffee cups at a window table in a cozy coffee shop, warm tones, city street outside, photorealistic, no text',
    ]
    if 'pics' not in res:
        fix(); res['pics'] = [tool('generate_image', {'prompt': p, 'aspect_ratio': '9:16'})['url'] for p in imgs]; save()
    pics = res['pics']
    ads = json.load(open(os.path.join(HERE, 'ad_texts.json')))
    for lang, a in ads.items():
        if f'ad_{lang}' in res: continue
        fix()
        v = tool('generate_speech', {'text': a['voice']})
        res[f'voice_{lang}'] = v
        info = tool('get_media_info', {'url': v['url']})
        secs = float(info.get('seconds') or info.get('duration') or 9)
        per = max(3.5, (secs + 1.2) / 3)
        scenes = [{'url': pics[0], 'seconds': per}, {'url': pics[1], 'seconds': per},
                  {'url': pics[2], 'seconds': per, 'text': a['end_text'], 'text_position': 'top'}]
        r = done(tool('make_video', {'scenes': scenes, 'format': '9:16', 'fade': True, 'voice_url': v['url'], 'captions': True, 'captions_language': lang, 'quality': '720p'}))
        res[f'ad_{lang}'] = r; save()
    for lang in ('az', 'tr', 'en'):
        if f'map_{lang}' in res: continue
        spec = json.load(open(os.path.join(HERE, f'map_{lang}.json')))
        res[f'map_{lang}'] = done(tool('make_map_video', spec)); save()
    res['credit'] = tool('credit_status', {})
    save()
    print(json.dumps(res, indent=1))
