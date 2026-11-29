# Resetting the point history

**日本語の要約:** 管理者は「ポイント付与履歴」画面の「履歴をリセット…」から、ポイント履歴と景品リクエストをすべて削除し、全員の残高を0に戻せます(テスト運用のデータを消して本番を始めるときなど)。アカウント・クラス・景品は残ります。操作ログは「残す」か「一緒に消す」かを選べます。実行の直前に自動でバックアップを保存し、確認のために `RESET` と入力する必要があります。

## When to use it

After trying the system with test data, before real use starts. It is not meant for everyday corrections: to fix a single mistake, cancel the award (it stays visible in the history, as intended).

## How

Administrator → **Award history** → **Reset history…** The dialog shows how many entries will be deleted. Choose what to do with the activity log, type `RESET`, press **Delete history**.

| | Deleted | Kept |
|---|---|---|
| Always | every point entry, every reward request (also pending ones), queued push notifications; all balances become 0 | accounts, passwords, classes, rewards |
| Optional | the activity log and the list of sent announcements | – (a single entry "History reset" is always written, so the reset itself is on record) |

Test accounts are not removed by a reset. Test *students* have no history afterwards, so **Accounts → Delete** removes them completely instead of anonymizing them. A test *teacher or administrator* appears in the activity log as the person who acted; they can only be removed completely if the activity log was cleared as well (otherwise they are anonymized, which is also fine).

## Safety

- Administrators only, enforced on the server (`POST /api/admin/history/reset`, `src/routes/reset.ts`). The request must contain the confirmation word.
- **A backup is written first.** If that fails, nothing is deleted. The backup contains the deleted history; to bring it back, follow [BACKUP-RESTORE.md](BACKUP-RESTORE.md).
- The ledger is append-only by design: database triggers reject UPDATE and DELETE. A reset is the one deliberate exception. It runs as a single transaction (remove the delete guard, delete, put the guard back, write the activity-log entry), so a failure rolls everything back and the guard can never be left off. After a reset the ledger is append-only again.
- At most 5 resets per hour per administrator.
