'use strict';

const fs = require('fs');

// The file a run summary is appended to when $GITHUB_STEP_SUMMARY is set. The path comes from the environment, so it is not trusted: the file is opened for appending only
// (nothing is created), without following a link (O_NOFOLLOW) and without blocking on a pipe (O_NONBLOCK), and what was opened is checked THROUGH the open file (no gap for a
// link to be swapped in): a regular file, one name (not a hard link to something else), owned by this user.
function appendStepSummary(file, text) {
  const { O_WRONLY, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (typeof O_NOFOLLOW !== 'number') throw new Error('this platform cannot refuse to follow a link');
  let fd;
  try { fd = fs.openSync(file, O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK); } catch (e) {
    throw new Error(e.code === 'ELOOP' ? 'it is a link' : e.code === 'ENOENT' ? 'it does not exist' : e.code === 'EISDIR' ? 'it is a folder' : `it cannot be opened for appending (${e.code || 'error'})`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('it is not a regular file');
    if (st.nlink !== 1) throw new Error('it has more than one name (a hard link)');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error('it belongs to another user');
    fs.writeSync(fd, `${text}\n`);
  } finally { fs.closeSync(fd); }
}

module.exports = { appendStepSummary };
