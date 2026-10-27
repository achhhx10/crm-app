import React from 'react';
import { Lightbulb } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';

/**
 * COACHING EN DIRECT — les mêmes axes que le débrief, calculés par le serveur
 * depuis les dispositions de la session. Le cockpit ne réinvente aucune règle.
 */
export function CoachingTipsCard({ axes }: { axes: string[] }) {
  if (axes.length === 0) return null;
  return (
    <Card data-testid="live-coaching" className="border-warning/25 bg-warning/5">
      <CardHeader className="p-4 pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Lightbulb className="h-4 w-4 text-warning" aria-hidden="true" />
          Coaching en direct
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-1.5 p-4 pt-0 text-xs text-muted-foreground">
        {axes.slice(0, 3).map((axis) => (
          <p key={axis} className="flex gap-1.5">
            <span aria-hidden="true" className="text-warning">•</span>
            <span>{axis}</span>
          </p>
        ))}
      </CardContent>
    </Card>
  );
}
