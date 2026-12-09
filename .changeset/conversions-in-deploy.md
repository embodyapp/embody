---
"@embody/host": minor
"@embody/storage": minor
"@embody/gateway": minor
"@embody/cloud-contracts": minor
"@embody/cli": minor
---

Hosted deploys now run entity conversions: the new release's service stages converted copies of the stored records while the previous release keeps serving, and just before the switch the controller takes a per-app snapshot, catches up with later writes and swaps the data in one transaction. Rollback over converted records offers option A (`--reverse`, default: the author's `down` functions run, records written since are kept) and option B (`--snapshot --confirm-data-loss`: the pre-conversion data is restored, later writes are lost, and the CLI states that first); a release without `down` offers only B. Snapshots are kept 30 days. Hosts expose a platform-only `/_embody/convert`; `AppManagement` rollback gains `mode` and `confirmDataLoss`, release summaries gain `snapshot`, and `error.detail` carries safe guidance.
