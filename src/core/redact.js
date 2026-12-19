// 输出脱敏：任何已知密码的字面量都不应进入工具结果。

export function redactSecrets(text, secrets) {
  if (typeof text !== "string" || text.length === 0) return text;
  const unique = [...new Set((secrets ?? []).filter((secret) => typeof secret === "string" && secret.length > 0))];
  unique.sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of unique) {
    out = out.split(secret).join("[redacted]");
  }
  return out;
}
