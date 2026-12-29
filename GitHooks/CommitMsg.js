#!/usr/bin/env node
// @aiep m1-workspace-skeleton-plan#feature/migrate-apply-hooks
// @aiep m1-workspace-skeleton-plan#feature/cli-commit-msg-shared-hook

const { validateCommitMessageFile } = require('./CommitMsgCommand.js');

if (require.main === module) {
  process.exit(validateCommitMessageFile(process.argv[2]));
}

module.exports = require('./CommitMsgCommand.js');
