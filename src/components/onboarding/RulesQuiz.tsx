import React, { useMemo, useState } from 'react';
import { CheckCircle2, HelpCircle } from 'lucide-react';
import { api } from '../../lib/api';
import { useOnboarding } from './context';

const QUESTIONS = [
  {
    id: 'duration',
    question: 'Combien de temps dure un lot avant que les fiches non travaillées retournent à la file ?',
    choices: ['15 jours', '30 jours', '60 jours'],
  },
  {
    id: 'coverage',
    question: 'Quel pourcentage minimum du lot doit être travaillé ?',
    choices: ['50 %', '80 %', '100 %'],
  },
  {
    id: 'leave',
    question: 'Que se passe-t-il pendant un congé validé par le manager ?',
    choices: ['Les compteurs continuent', 'Les compteurs sont gelés', 'Le lot est supprimé'],
  },
] as const;

/**
 * Quiz des règles du portefeuille.
 *
 * Les bonnes réponses ne sont pas dans ce fichier : le score est calculé par
 * le serveur, qui valide l'étape `portfolio-rules` à 3/3. L'agent peut
 * recommencer autant de fois que nécessaire.
 */
export function RulesQuiz() {
  const { state, refresh } = useOnboarding();
  const completed = useMemo(
    () => state?.steps.find((step) => step.key === 'portfolio-rules')?.status === 'completed',
    [state],
  );
  const [answers, setAnswers] = useState<Array<number | null>>([null, null, null]);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<{ score: number; total: number; passed: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!state) return null;

  if (completed) {
    return (
      <section data-tour="rules-quiz" aria-labelledby="rules-quiz-title" className="rounded-lg border border-success/30 bg-success/5 p-4">
        <h2 id="rules-quiz-title" className="flex items-center gap-2 text-sm font-semibold text-success">
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
          Règles validées
        </h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Vous avez répondu correctement aux trois questions. Cette étape est enregistrée.
        </p>
      </section>
    );
  }

  const ready = answers.every((answer) => answer !== null);

  const submit = async () => {
    if (!ready || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await api.onboarding.quiz(answers as number[]);
      setResult({ score: response.score, total: response.total, passed: response.passed });
      if (response.passed) {
        window.dispatchEvent(new CustomEvent('onboarding:event', { detail: { key: 'rules-quiz-passed' } }));
        await refresh();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Quiz indisponible');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      data-tour="rules-quiz"
      aria-labelledby="rules-quiz-title"
      className="rounded-lg border border-border bg-card p-4 shadow-card"
    >
      <h2 id="rules-quiz-title" className="flex items-center gap-2 text-sm font-semibold">
        <HelpCircle className="h-4 w-4 text-primary" aria-hidden="true" />
        Trois questions pour valider
      </h2>
      <p className="mt-1 text-xs text-muted-foreground">
        Répondez correctement aux trois questions. En cas d’erreur, vous pouvez recommencer
        immédiatement.
      </p>

      <ol className="mt-3 space-y-3">
        {QUESTIONS.map((question, index) => (
          <li key={question.id}>
            <p className="text-sm font-medium">
              {index + 1}. {question.question}
            </p>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {question.choices.map((choice, choiceIndex) => (
                <button
                  key={choice}
                  type="button"
                  onClick={() =>
                    setAnswers((previous) => previous.map((value, i) => (i === index ? choiceIndex : value)))
                  }
                  aria-pressed={answers[index] === choiceIndex}
                  className={`inline-flex min-h-8 items-center rounded-md border px-2.5 text-xs transition-colors ${
                    answers[index] === choiceIndex
                      ? 'border-primary bg-primary/10 text-foreground'
                      : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {choice}
                </button>
              ))}
            </div>
          </li>
        ))}
      </ol>

      {result && !result.passed && (
        <p role="status" className="mt-3 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-2 text-xs text-foreground">
          {result.score} bonne{result.score > 1 ? 's' : ''} réponse{result.score > 1 ? 's' : ''} sur {result.total}.
          Relisez les règles et réessayez.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!ready || submitting}
          className="inline-flex min-h-9 items-center rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? 'Vérification…' : 'Valider mes réponses'}
        </button>
        {result && !result.passed && (
          <button
            type="button"
            onClick={() => {
              setAnswers([null, null, null]);
              setResult(null);
            }}
            className="inline-flex min-h-9 items-center rounded-md border border-border px-3 text-sm hover:bg-accent"
          >
            Recommencer
          </button>
        )}
      </div>
    </section>
  );
}
