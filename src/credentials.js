// Keep gate credentials out of unrelated subprocesses and fail closed if a
// known credential appears in data headed for an external tool or checkpoint.
function secrets(env = process.env, extra = []) {
  return [...new Set([process.env.GITHUB_TOKEN, process.env.SONAR_TOKEN,
    env.GITHUB_TOKEN, env.SONAR_TOKEN, ...extra].filter((value) => typeof value === 'string' && value.length > 0))];
}

export function isolatedEnv(env = process.env, extra = []) {
  const sensitive = secrets(env, extra);
  return Object.fromEntries(Object.entries(env).filter(([key, value]) =>
    key !== 'GITHUB_TOKEN' && key !== 'SONAR_TOKEN' &&
    !(typeof value === 'string' && sensitive.some((secret) => value.includes(secret)))));
}

export function redactCredentials(value, extra = []) {
  let text = String(value);
  for (const secret of secrets(process.env, extra)) {
    text = text.split(secret).join('[REDACTED]');
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) text = text.split(escaped).join('[REDACTED]');
  }
  return text;
}

export function assertNoCredentials(value, extra = []) {
  const sensitive = secrets(process.env, extra);
  let found = false;
  JSON.stringify(value, (_key, item) => {
    if (typeof item === 'string' && sensitive.some((secret) =>
      item.includes(secret) || item.includes(JSON.stringify(secret).slice(1, -1)))) found = true;
    return item;
  });
  if (found) throw new Error('Gate credentials detected in data; operation refused');
}
