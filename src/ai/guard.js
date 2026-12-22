// Rejects LLM text that mentions a number or a player that was not in its input.
import { TEAMS } from '../engine.js';

const WORDS = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred first second third fourth fifth half dozen century double triple twice'.split(' ');
const PLAYERS = TEAMS.flatMap((t) => t.batters);

export function isGrounded(text, facts) {
  const source = JSON.stringify(facts).toLowerCase();
  const out = text.toLowerCase();
  const allowed = new Set(source.match(/\d+(\.\d+)?/g) ?? []);
  if ((out.match(/\d+(\.\d+)?/g) ?? []).some((n) => !allowed.has(n))) return false;
  // Spelled-out numbers are only allowed if the input used the same word.
  const has = (haystack, word) => new RegExp(`\\b${word}s?\\b`).test(haystack);
  if (WORDS.some((w) => has(out, w) && !has(source, w))) return false;
  return PLAYERS.every((p) => p.toLowerCase().split(' ').every((part) => !has(out, part) || source.includes(part)));
}
