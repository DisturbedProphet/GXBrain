import { CircleAlert, CircleCheck } from 'lucide-react';
import { useRef } from 'react';

export function Toast({ message, error, onDismiss }: { message: string; error?: boolean; onDismiss: () => void }) {
  const start = useRef(0);
  const Icon = error ? CircleAlert : CircleCheck;
  return (
    <div className="toast" role={error ? 'alert' : 'status'} data-error={error || undefined}
      onPointerDown={(event) => {
        start.current = event.clientY;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerUp={(event) => { if (start.current - event.clientY > 24) onDismiss(); }}>
      <Icon size={18} /><span>{message}</span>
    </div>
  );
}
