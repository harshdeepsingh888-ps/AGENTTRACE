import { Link, Outlet } from "react-router";

import { useConnection } from "../connection/ConnectionProvider";

export function AppLayout() {
  const { connection, disconnect } = useConnection();

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-20 border-b border-gray-200 bg-white/95 backdrop-blur dark:border-gray-800 dark:bg-gray-950/95">
        <div className="mx-auto flex h-12 max-w-[1600px] items-center gap-4 px-4">
          <Link to="/" className="flex items-center gap-2 font-semibold">
            <img src="/favicon.svg" alt="" className="h-5 w-5" />
            AgentTrace
          </Link>
          <span className="truncate text-xs text-gray-500 dark:text-gray-400" title="Connected server">
            {connection?.baseUrl}
          </span>
          <button
            type="button"
            onClick={() => disconnect()}
            className="ml-auto rounded-md border border-gray-300 px-3 py-1 text-sm hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800"
          >
            Disconnect
          </button>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-4">
        <Outlet />
      </main>
    </div>
  );
}
