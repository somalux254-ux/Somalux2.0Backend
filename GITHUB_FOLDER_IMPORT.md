# Admin GitHub Folder Import

The Books Admin page at `/books/admin/github-import` can upload one selected local folder into a new public repository. The backend stages one folder at a time, writes a README index, creates the repository, and pushes it with Git.

## Backend configuration

Set these variables in the backend environment only:

```env
GITHUB_FOLDER_IMPORT_ACCOUNTS=somalux254-ux,PaltechSomalux
GITHUB_FOLDER_IMPORT_DEFAULT_OWNER=somalux254-ux
GITHUB_FOLDER_IMPORT_TOKEN_SOMALUX254_UX=<server-only GitHub token>
GITHUB_FOLDER_IMPORT_TOKEN_PALTECHSOMALUX=<server-only GitHub token>
GITHUB_FOLDER_UPLOAD_TMP_DIR=/path/to/a/volume/with-enough-free-space
```

The admin page lists configured accounts and always includes the Past Papers destination from `GITHUB_PAST_PAPERS_OWNER` (default `PaltechSomalux`); `somalux254-ux` remains the default Books destination. Each owner needs a matching **classic personal access token** with the `public_repo` scope, because this importer creates public repositories through `POST /user/repos` and pushes their contents. Fine-grained tokens cannot authorize repository creation through this endpoint. The existing `GITHUB_BOOKS_TOKEN` for the single `SomaluxBooks` repository is not reused because its restricted repository access cannot create separate repositories. Never put these tokens in frontend configuration or commit them.

The backend host must have Git installed and the staging directory must have at least the selected folder's size plus 512 MB free. The importer accepts folders up to 10 GB, files up to 95 MB, and keeps the selected folder staged until the push succeeds. Configure the staging path on a disk with enough capacity; the default system temporary directory may be too small.

The page creates one private repository per upload. GitHub may temporarily throttle repository creation; when that happens, the staged files remain available and the page can retry repository creation without uploading the folder again. Do not repeatedly retry while GitHub is throttling the account.

## Past-paper storage

Past-paper uploads use a separate public repository, `PaltechSomalux/SomaluxPastPapers`, and do not use the folder importer. Configure these backend-only variables:

```env
GITHUB_PAST_PAPERS_OWNER=PaltechSomalux
GITHUB_PAST_PAPERS_REPO=SomaluxPastPapers
GITHUB_PAST_PAPERS_BRANCH=main
GITHUB_PAST_PAPERS_TOKEN=<server-only token for PaltechSomalux>
```

Create and initialize the public repository first, then create a fine-grained token restricted to it with **Contents: Read and write** permission. Do not put this token in frontend environment variables or commit it. Existing past papers stored in Supabase remain readable; new uploads and replacements use this repository.