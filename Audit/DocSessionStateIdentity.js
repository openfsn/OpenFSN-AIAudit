// @aiep single-document-logical-transaction-plan#feature/transaction
function bindLoadedSessionState(session, identity, rawHash) {
  Object.defineProperties(session, {
    __loadedIdentity: { value: identity, writable: true, enumerable: false, configurable: true },
    __loadedRawHash: { value: rawHash, writable: true, enumerable: false, configurable: true },
  });
}
function sameLoadedSessionState(expected, actual) {
  if (!expected.__loadedRawHash || !expected.__loadedIdentity) return true;
  return expected.__loadedRawHash === actual.__loadedRawHash
    && ['dev', 'ino', 'size', 'nlink', 'mtimeNs'].every((key) => expected.__loadedIdentity[key] === actual.__loadedIdentity[key]);
}
module.exports = { bindLoadedSessionState, sameLoadedSessionState };
