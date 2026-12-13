import { useEffect, useState } from "react";

export function ElapsedTime({ startTime }: { startTime: number }) {
  const [time, setTime] = useState(Date.now);

  useEffect(() => {
    const interval = setInterval(() => setTime(Date.now()), 100);
    return () => clearInterval(interval);
  }, []);

  const elapsed = (time - startTime) / 1000;
  return (
    <span role="timer" className="tabular-nums">
      {elapsed.toFixed(1)}s
    </span>
  );
}
