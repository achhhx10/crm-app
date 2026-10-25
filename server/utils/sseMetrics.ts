/**
 * Compteur de connexions SSE ouvertes dans CE processus.
 *
 * Pourquoi un compteur dédié plutôt qu'un `EventEmitter.listenerCount` :
 *   - un client SSE est une réponse HTTP longue, pas seulement un abonné au
 *     bus mémoire ; le bus ne voit pas les connexions d'une autre réplique ;
 *   - le tableau de bord admin doit pouvoir dire « 0 connexion » sans exposer
 *     ni le jeton de flux ni l'identité des utilisateurs connectés.
 *
 * Le compteur est volontairement MONO-PROCESS et sans agrégation : il décrit
 * l'instance qui répond à la requête. C'est la seule information qu'un
 * endpoint local peut garantir sans base ni coordination distribuée.
 *
 * INVARIANT : `decrement()` ne descend jamais sous zéro. `stream.ts` protège
 * déjà chaque connexion par un booléen local (un seul décrément par socket),
 * mais un double `close`/`error` ne doit jamais produire un compteur négatif
 * qui ferait croire à une fuite ou masquerait une vraie connexion.
 */

let connections = 0;

/** Une réponse SSE vient d'envoyer ses en-têtes : la connexion est ouverte. */
export function incrementSseConnection(): number {
  connections += 1;
  return connections;
}

/**
 * Ferme une connexion SSE. Idempotence de l'appelant attendue, mais le
 * plancher à zéro rend un double appel inoffensif.
 */
export function decrementSseConnection(): number {
  if (connections > 0) connections -= 1;
  return connections;
}

/** Nombre de connexions SSE actuellement ouvertes dans ce processus. */
export function getSseConnectionCount(): number {
  return connections;
}

/**
 * Remise à zéro — réservée aux tests. Aucun chemin de production ne l'appelle :
 * un redémarrage repart naturellement de zéro, et une remise à zéro à chaud
 * ferait mentir le cockpit.
 */
export function resetSseMetricsForTests(): void {
  connections = 0;
}
