"""Close the open free Studio trials (no free trial any more).

Run inside the billing container:  python - [--apply] < close_trials.py
Dry run prints each trial account's state (also the backup to keep).
--apply sets each unpaid trial account back to the free plan: budget = spend + FREE_USD,
models = [FREE_MODEL], and marks billing_users.trial.closed.
"""
import sys, os, json, time
for p in (os.getcwd(), '/app'):
    if p not in sys.path:
        sys.path.insert(0, p)
import main as m

apply = '--apply' in sys.argv
print('TRIAL_USD in this process:', m.TRIAL_USD)
now = time.time()
n = 0
for t in m.db.billing_trials.find({}):
    uid = t.get('uid')
    st = m.db.billing_users.find_one({'_id': uid}) or {}
    paid = m.db.billing_payments.count_documents({'user_id': uid})
    r = m.ll('GET', '/customer/info', params={'end_user_id': uid})
    info = r.json() if r.status_code == 200 else {'status': r.status_code}
    models = info.get('allowed_model_region') and None
    rec = {'uid': uid, 'paid': paid, 'trial': st.get('trial'), 'base': st.get('base'),
           'applied': st.get('applied'), 'customer': info}
    print('BACKUP', json.dumps(rec, default=str))
    if paid or (st.get('trial') or {}).get('closed'):
        print('  skip', uid, 'paid' if paid else 'already closed')
        continue
    spend = m.get_spend(uid)
    print(f'  close {uid}: spend {spend:.6f} -> budget {spend + m.FREE_USD:.6f}, models [{m.FREE_MODEL}]')
    if apply:
        m.set_customer(uid, spend + m.FREE_USD, [m.FREE_MODEL])
        m.db.billing_users.update_one({'_id': uid}, {'$set': {'trial.closed': now}})
        after = m.ll('GET', '/customer/info', params={'end_user_id': uid}).json()
        print('  AFTER', json.dumps({k: after.get(k) for k in ('spend', 'max_budget', 'allowed_models', 'models')}, default=str),
              (after.get('litellm_budget_table') or {}).get('max_budget'))
    n += 1
print('trial accounts to close:', n, '(applied)' if apply else '(dry run)')
