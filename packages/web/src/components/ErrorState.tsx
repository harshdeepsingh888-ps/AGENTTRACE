import { isApiError } from "../api/client";

/** A sentence that says what failed and what to do, for any query error. */
export function describeError(error: unknown, what: string): string {
  if (isApiError(error, "network")) {
    return `${error.message} Is it running? Start it with npm start, then retry.`;
  }
  if (isApiError(error, "not_found")) {
    return `${what} was not found. It may belong to another project, or the link may be wrong.`;
  }
  if (isApiError(error)) {
    return error.message;
  }
  return `Something went wrong while loading ${what.toLowerCase()}.`;
}

interface ErrorStateProps {
  title: string;
  error: unknown;
  what: string;
  onRetry?: () => void;
}

export function ErrorState({ title, error, what, onRetry }: ErrorStateProps) {
  return (
    <div
      role="alert"
      className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
    >
      <p className="font-semibold">{title}</p>
      <p className="mt-1">{describeError(error, what)}</p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded-md border border-red-300 bg-white px-3 py-1.5 font-medium text-red-900 hover:bg-red-100 dark:border-red-800 dark:bg-red-950 dark:text-red-100 dark:hover:bg-red-900"
        >
          Retry
        </button>
      )}
    </div>
  );
}
