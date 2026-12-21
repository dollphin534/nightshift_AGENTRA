export const sharedState = { items: [] };

export function add(a, b) {
  return a + b;
}

export function normalize(text) {
  return text.trim().toLowerCase();
}

export function unique(values) {
  return [...new Set(values)];
}

export function delay(ms, value) {
  return new Promise((resolve) => setTimeout(resolve, ms, value));
}
