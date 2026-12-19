import { siPython } from "simple-icons";

export function PythonIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
      <path d={siPython.path} />
    </svg>
  );
}
