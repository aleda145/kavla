import { useEffect, useState } from "react";

// Short chart requests finish before the controls would be useful.
// Only delay the indicator, keeping the original start time for the timer.
export function useDelayedRunning(startTime: number | null) {
  const [shown, setShown] = useState<number | null>(null);
  useEffect(() => {
    if (startTime === null) return;
    const timer = setTimeout(() => setShown(startTime), Math.max(0, startTime + 150 - Date.now()));
    return () => clearTimeout(timer);
  }, [startTime]);
  return startTime !== null && shown === startTime;
}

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
