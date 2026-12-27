import { AuthPage } from './account/AuthPage';
import { BoardPage } from './board/BoardPage';
import { HomePage } from './home/HomePage';
import { matchRoute, usePathname } from './lib/router';
import { TestPage } from './test-page/TestPage';
import { PageHeader } from './ui/PageHeader';
import { WorkspacePage } from './workspace/WorkspacePage';

export function App() {
  const route = matchRoute(usePathname());
  switch (route.name) {
    case 'home':
      return withHeader(<HomePage />);
    case 'test':
      return withHeader(<TestPage />);
    case 'workspace':
      return withHeader(<WorkspacePage key={route.workspaceId} workspaceId={route.workspaceId} />);
    case 'login':
      return withHeader(<AuthPage key="login" mode="login" />, false);
    case 'signup':
      return withHeader(<AuthPage key="signup" mode="signup" />, false);
    case 'board':
      return <BoardPage key={route.boardId} boardId={route.boardId} />; // the board has its own top bar
    case 'not-found':
      return withHeader(
        <main className="shell">
          <h1>Page not found</h1>
          <p>
            <a href="/">Go to the start page</a>
          </p>
        </main>,
      );
  }
}

/** Every page but the board: the slim header (brand and theme toggle) above it. */
function withHeader(page: React.ReactNode, brand = true) {
  return (
    <div className="page">
      <PageHeader brand={brand} />
      {page}
    </div>
  );
}
