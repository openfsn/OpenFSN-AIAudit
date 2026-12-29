Vendored Markdown parser source for Document Gate.

`marked/` contains local source copied from:

- `marked@18.0.2` (MIT)

Document Gate imports this local vendored file so `Scripts/AuditScript/` can be copied to another project and run without that project installing Markdown parser dependencies in its root `node_modules`.

Front matter is parsed by Document Gate's own small parser because the MVP only accepts top-of-file, one-line string scalar metadata fields.

Do not edit vendored package files by hand. To refresh the vendor file, copy `marked@18.0.2/lib/marked.esm.js` and `LICENSE.md` into `marked/`, then rerun `npm run test:audit-integration`.
