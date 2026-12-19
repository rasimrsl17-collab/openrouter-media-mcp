"""Probe how LiteLLM treats a zero budget for the throwaway id: second chat, then budget -0.000001."""
import sys, os, requests
sys.path.insert(0, '/app')
import main
UID = '6b2600000000000000f4ee01'
U = os.environ['LITELLM_URL']; H = {'Authorization': 'Bearer ' + os.environ['LITELLM_MASTER_KEY']}
def info():
    j = requests.get(U + '/customer/info', params={'end_user_id': UID}, headers=H, timeout=30).json()
    return {'max_budget': (j.get('litellm_budget_table') or {}).get('max_budget', j.get('max_budget')), 'spend': j.get('spend')}
def chat():
    r = requests.post(U + '/chat/completions', headers=H, timeout=120, json={'model': main.FREE_MODEL, 'user': UID, 'max_tokens': 20, 'messages': [{'role': 'user', 'content': 'Reply: ok'}]})
    return r.status_code, (r.json().get('error') or {}).get('message', '')[:80] if r.status_code != 200 else 'answered'
print('now', info(), 'second chat', chat())
try:
    main.set_customer(UID, -0.000001, [main.FREE_MODEL]); print('negative budget accepted', info(), 'chat', chat())
except Exception as e:
    print('negative budget refused', str(e)[:80])
