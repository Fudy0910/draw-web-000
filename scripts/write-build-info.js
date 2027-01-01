const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
// GitHub 下載的 ZIP 會把 build-commit.txt 換成實際的 commit 編號；git 工作目錄則向 git 查詢。
let commit = fs.readFileSync(path.join(root, 'build-commit.txt'), 'utf8').trim();
if (!/^[0-9a-f]{40}$/.test(commit)) {
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch (_) {
    commit = null;
  }
}
fs.writeFileSync(path.join(root, 'build-info.json'), `${JSON.stringify({ commit })}\n`);
