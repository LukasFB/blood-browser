// Supplement an automation profile that only encounters missing window names.
import { execFileSync } from 'node:child_process';

const [bin] = process.argv.slice(2);
if (!bin || !process.env.LLVM_PROFILE_FILE) {
  throw Error('Set LLVM_PROFILE_FILE and pass the instrumented blood-browser executable.');
}

const page = '<!doctype html><meta charset=utf-8><body><aside></aside><form name="preferences">' +
  '<label><span>Visible</span><input type="checkbox"></label>'.repeat(90) + '</form>';

// Each insertion and removal changes the tree, forcing a fresh named lookup.
function readForm() {
  const panel = document.querySelector('aside');
  const form = document.querySelector('form');
  let matches = 0;
  for (let i = 0; i < 960; i++) {
    const item = document.createElement('label');
    panel.appendChild(item);
    if (window.preferences === form) matches++;
    item.remove();
    if (window.preferences === form) matches++;
  }
  form.remove();
  if (window.preferences !== undefined) throw Error('Detached form still visible on window');
  return matches;
}

const result = JSON.parse(execFileSync(bin, [
  'eval', '-j', '1', '--html', page, '--wait-until', 'load', '--script', `(${readForm})()`, '--json',
], { encoding: 'utf8' }));
if (result.data !== 1920 || result.notes?.length) throw Error('Failed to resolve the named form after DOM changes');
