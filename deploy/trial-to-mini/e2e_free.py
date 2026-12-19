"""New account gets no free credit: a throwaway id (no real user) goes through ensure_user, then a fake $1 payment.
Run: docker exec -i billing python - < e2e_free.py <phase>   phases: new | pay | cleanup"""
import sys, os, time, requests
sys.path.insert(0, '/app')
import main
from bson import ObjectId

UID = '6b2600000000000000f4ee01'  # not a real user
U = os.environ['LITELLM_URL']; H = {'Authorization': 'Bearer ' + os.environ['LITELLM_MASTER_KEY']}
phase = sys.argv[1] if len(sys.argv) > 1 else 'new'
db = main.db

def info():
    r = requests.get(U + '/customer/info', params={'end_user_id': UID}, headers=H, timeout=30)
    if r.status_code != 200:
        return None
    j = r.json()
    return {'models': j.get('models'), 'max_budget': (j.get('litellm_budget_table') or {}).get('max_budget', j.get('max_budget')), 'spend': j.get('spend')}

def chat(model):
    r = requests.post(U + '/chat/completions', headers=H, timeout=120,
                      json={'model': model, 'user': UID, 'max_tokens': 30, 'messages': [{'role': 'user', 'content': 'Reply with one word: ok'}]})
    return r.status_code, (r.json().get('error') or {}).get('message', '')[:90] if r.status_code != 200 else 'answered'

if phase == 'new':
    assert not db.users.find_one({'_id': ObjectId(UID)}), 'test id is a real user!'
    assert not db.billing_users.find_one({'_id': UID}), 'test id already known'
    print('FREE_USD', main.FREE_USD)
    st = main.ensure_user(UID)
    print('billing base', st.get('base'))
    print('customer', info())
    print('chat free model', chat(main.FREE_MODEL))
elif phase == 'pay':
    db.billing_payments.insert_one({'_id': 'e2e_free_test_1', 'user_id': UID, 'credit': main.PLANS['1']['credit'], 'usd': 1, 't': time.time()})
    main.sync_paid(UID)
    print('customer after $1', info())
    print('chat Studio model', chat(main._mini_models()[0]))
elif phase == 'cleanup':
    print('payments', db.billing_payments.delete_many({'user_id': UID}).deleted_count)
    print('billing_users', db.billing_users.delete_many({'_id': UID}).deleted_count)
    print('litellm delete', requests.post(U + '/customer/delete', headers=H, json={'user_ids': [UID]}, timeout=30).status_code, 'now', info())
