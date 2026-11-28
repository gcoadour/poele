/**
 * Évalue les petites formules du cloud Agua IOT (ex. "#/2", "# x 2 - 10")
 * sans utiliser eval(). « # » est remplacé par la valeur brute.
 * Opérateurs : + - * x /  (priorité classique, résultat tronqué en entier).
 */
export function evaluate(formula, value) {
  const expr = String(formula).replace(/#/g, String(value)).replace(/\s+/g, '');
  const tokens = expr.match(/\d+(?:\.\d+)?|[+\-*x/]/g) || [];
  if (!tokens.length || tokens.join('') !== expr) throw new Error(`Formule invalide : ${formula}`);

  // Signe négatif en tête.
  if (tokens[0] === '-') tokens.splice(0, 2, String(-Number(tokens[1])));

  const terms = [];
  let current = Number(tokens[0]);
  for (let i = 1; i < tokens.length; i += 2) {
    const op = tokens[i];
    const n = Number(tokens[i + 1]);
    if (Number.isNaN(n)) throw new Error(`Formule invalide : ${formula}`);
    if (op === '*' || op === 'x') current *= n;
    else if (op === '/') current /= n;
    else {
      terms.push(current, op);
      current = n;
    }
  }
  terms.push(current);

  let out = terms[0];
  for (let i = 1; i < terms.length; i += 2) {
    out = terms[i] === '+' ? out + terms[i + 1] : out - terms[i + 1];
  }
  return Math.trunc(out);
}
