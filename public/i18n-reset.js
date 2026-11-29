'use strict';
// Japanese text for the history reset tool (extends the table of i18n.js; load it right after i18n.js).
Object.assign(JA, {
  // screens
  'Reset history…': '履歴をリセット…',
  'Reset history': '履歴のリセット',
  'Delete history': '履歴を削除する',
  'This permanently deletes {transactions} point entries and {redemptions} reward requests ({pending} still pending), and sets every balance to 0. Accounts, classes and rewards are kept.': 'ポイント履歴{transactions}件と景品リクエスト{redemptions}件(うち未処理{pending}件)を完全に削除し、全員の残高を0に戻します。アカウント・クラス・景品は残ります。',
  'A backup is saved automatically just before. To undo a mistake, restore that backup (see docs/BACKUP-RESTORE.md).': '実行の直前に自動でバックアップを保存します。間違えた場合は、そのバックアップから復元できます(docs/BACKUP-RESTORE.md を参照)。',
  'What to do with the activity log': '操作ログの扱い',
  'Keep the activity log and sent announcements': '操作ログと送信済みのお知らせは残す',
  'Also clear the activity log and sent announcements ({n} entries)': '操作ログと送信済みのお知らせも消す({n}件)',
  'Type RESET to confirm': '確認のため RESET と入力してください',
  'History cleared. A backup was saved first.': '履歴を削除しました。事前にバックアップを保存済みです。',
  // activity log label and server message
  'History reset': '履歴をリセット',
  'Type RESET to confirm.': '確認のため RESET と入力してください。',
});
