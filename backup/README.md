# Private copy of accounts and reading progress

Firebase remains the live system for sign-in and "continue reading".
`ohara_backup.py` copies both to `~/Ohara-data` on the Mac every 15 minutes,
then sends a snapshot to an Oracle server over SSH. Nothing is ever written to
this repo, because it is public.

Stored: email, name, sign-in method, salted password hash, last chapter per
novel, and ratings. Real passwords are not stored; Firebase never reveals them.

## Setup
1. Firebase console > Project settings > Service accounts > **Generate new
   private key**. Save it as `~/Ohara-data/service-account.json`, `chmod 600`.
2. Create `~/Ohara-data/config.json`:
   ```json
   { "database": "default",
     "oracle": { "host": "ubuntu@SERVER", "key": "~/.ssh/KEY", "folder": "ohara-data" } }
   ```
   Leave out `oracle` to keep only the Mac copy.
3. `python3 backup/ohara_backup.py run`, then `python3 backup/ohara_backup.py install`.

`status` shows the counts and the last run. To look inside:
`sqlite3 ~/Ohara-data/ohara.db "SELECT email, novel, chapter FROM progress JOIN accounts USING(uid)"`

Rows are never deleted automatically. If someone asks to have their account
erased, delete it in Firebase, here, and from the dated files on Oracle.
