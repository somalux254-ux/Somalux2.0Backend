# Admin GitHub Folder Import

The Books Admin page at `/books/admin/github-import` can upload one selected local folder into a new private repository. The backend stages one folder at a time, writes a README index, creates the repository, and pushes it with Git.

## Backend configuration

Set these variables in the backend environment only:

```env
GITHUB_FOLDER_IMPORT_ACCOUNTS=somalux254-ux
GITHUB_FOLDER_IMPORT_DEFAULT_OWNER=somalux254-ux
GITHUB_FOLDER_IMPORT_TOKEN_SOMALUX254_UX=<server-only GitHub token>
GITHUB_FOLDER_UPLOAD_TMP_DIR=/path/to/a/volume/with-enough-free-space
```

The admin page lists only accounts in `GITHUB_FOLDER_IMPORT_ACCOUNTS`; `somalux254-ux` is the default. To enable another account, add its login to that comma-separated list and configure a matching token variable, such as `GITHUB_FOLDER_IMPORT_TOKEN_OTHER_ACCOUNT`. Each token must belong to its named account and be authorized to create private repositories and push their contents. The existing `GITHUB_BOOKS_TOKEN` for the single `SomaluxBooks` repository is not reused because its restricted repository access cannot create separate repositories. Never put these tokens in frontend configuration or commit them.

The backend host must have Git installed and the staging directory must have at least the selected folder's size plus 512 MB free. The importer accepts folders up to 10 GB, files up to 95 MB, and keeps the selected folder staged until the push succeeds. Configure the staging path on a disk with enough capacity; the default system temporary directory may be too small.

The page creates one private repository per upload. GitHub may temporarily throttle repository creation; when that happens, the staged files remain available and the page can retry repository creation without uploading the folder again. Do not repeatedly retry while GitHub is throttling the account.