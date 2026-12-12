import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router";

import { useConnection } from "../connection/ConnectionProvider";

/** Sends the user to Connect, remembering where they were going. */
export function RequireConnection({ children }: { children: ReactNode }) {
  const { connection } = useConnection();
  const location = useLocation();

  if (connection === null) {
    const from = `${location.pathname}${location.search}`;
    return <Navigate to="/connect" replace state={{ from }} />;
  }
  return children;
}
