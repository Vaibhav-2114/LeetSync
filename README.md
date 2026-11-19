# LeetSync

A Manifest V3 Chrome extension that commits accepted LeetCode solutions to a GitHub repository.

## Install

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder.
4. Open the LeetSync popup, paste a GitHub token, and enter `owner/repo`. LeetSync checks the token, repository, and branch before saving the connection.

Create a GitHub fine-grained personal access token with **Contents: Read and write** on that repository. The token stays in Chrome storage and is only sent to `api.github.com`.

Stay logged in to [leetcode.com](https://leetcode.com) in Chrome. LeetSync uses that session to read accepted code.

## Use

Submit a problem on LeetCode. When it is accepted, LeetSync writes a single file to your repo. That still works if you leave the problem page; the extension checks for new accepts about once a minute.

**Sync last accepted** in the popup can push the latest accept without opening a problem tab.

**Sync all unsynced accepts** imports accepted LeetCode submissions that are not already recorded by LeetSync. It safely skips submissions that have already been synced; when LeetCode only exposes its fallback recent-accepts feed, the popup will say that it scanned recent submissions.

Use the **Test connection** button to check changed settings without saving them. Changing the repository, branch, or file path starts a fresh sync history for that destination, so the dashboard never mixes data from two locations.

Default path (one file per problem, no folder):

```text
{num}-{slug}.{ext}
```

Example: `1-two-sum.py`

Placeholders: `{num}`, `{slug}`, `{title}`, `{difficulty}`, `{lang}`, `{ext}`.

## Notes

LeetCode changes private APIs from time to time. LeetSync reads submissions through GraphQL first, then falls back to older REST endpoints.
