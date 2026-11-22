/**
 * Répartition des largeurs du tableau des prospects.
 *
 * Contrainte : le tableau ne doit JAMAIS produire de scroll horizontal. La
 * somme des largeurs rendues doit donc être exactement la largeur du
 * conteneur. On répartit l'espace disponible entre les colonnes fluides selon
 * des ratios, en respectant une largeur minimale par colonne.
 *
 * Quand l'espace manque (somme des minimums > disponible), on répartit quand
 * même tout l'espace proportionnellement : les colonnes deviennent étroites,
 * mais rien ne déborde. Le passage en cartes (< 768 px) prend le relais avant
 * que ce cas ne devienne illisible.
 */

export type WidthSpec = {
  key: string;
  /** Poids relatif ; seule la proportion entre colonnes compte. */
  ratio: number;
  /** Largeur minimale en pixels. */
  min: number;
};

/**
 * Calcule des largeurs entières dont la somme vaut exactement `available`.
 * Les colonnes reçoivent au moins `min` tant que la place le permet.
 */
export function computeWidths(available: number, specs: WidthSpec[]): Record<string, number> {
  const total = Math.max(0, Math.round(available));
  if (specs.length === 0) return {};
  if (total === 0) return Object.fromEntries(specs.map((s) => [s.key, 0]));

  const ratioSum = specs.reduce((sum, s) => sum + Math.max(0, s.ratio), 0) || specs.length;
  const raw = specs.map((s) => (total * Math.max(0, s.ratio || 1)) / ratioSum);
  const mins = specs.map((s) => Math.max(0, Math.round(s.min)));
  const minSum = mins.reduce((a, b) => a + b, 0);

  let widths: number[];
  if (minSum >= total) {
    // Pas assez de place pour les minimums : on reste proportionnel, sans
    // déborder. Les colonnes seront simplement très étroites.
    widths = raw.map((w) => (total * w) / raw.reduce((a, b) => a + b, 0));
  } else {
    widths = raw.map((w, i) => Math.max(mins[i], w));
    let sum = widths.reduce((a, b) => a + b, 0);

    if (sum > total) {
      // Les minimums tiennent, mais la somme dépasse : on retire l'excédent
      // aux colonnes qui ont de la marge, proportionnellement à leur marge.
      let over = sum - total;
      const slack = widths.map((w, i) => w - mins[i]);
      const slackSum = slack.reduce((a, b) => a + b, 0);
      if (slackSum > 0) {
        widths = widths.map((w, i) => w - (over * slack[i]) / slackSum);
      }
    } else if (sum < total) {
      // Place restante : on la redistribue au prorata des ratios.
      const extra = total - sum;
      widths = widths.map((w, i) => w + (extra * Math.max(0, specs[i].ratio || 1)) / ratioSum);
    }
  }

  // Arrondi exact : on retire les décimales puis on rend les pixels manquants
  // aux colonnes ayant la plus grande partie fractionnaire.
  const floors = widths.map((w) => Math.floor(w));
  let remainder = total - floors.reduce((a, b) => a + b, 0);
  const order = widths
    .map((w, i) => ({ i, frac: w - Math.floor(w) }))
    .sort((a, b) => b.frac - a.frac);
  const result = [...floors];
  for (let k = 0; k < order.length && remainder > 0; k += 1) {
    result[order[k].i] += 1;
    remainder -= 1;
  }
  // Si l'arrondi a créé un pixel de trop (cas rare), on le retire à la plus
  // large colonne encore positive.
  while (remainder < 0) {
    const widest = result.indexOf(Math.max(...result));
    if (result[widest] <= 0) break;
    result[widest] -= 1;
    remainder += 1;
  }

  return Object.fromEntries(specs.map((s, i) => [s.key, Math.max(0, result[i])]));
}
