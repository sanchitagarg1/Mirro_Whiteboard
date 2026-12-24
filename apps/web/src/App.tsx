import { AuthPage } from './account/AuthPage';
import { BoardPage } from './board/BoardPage';
import { HomePage } from './home/HomePage';
import { matchRoute, usePathname } from './lib/router';
import { TestPage } from './test-page/TestPage';
import { WorkspacePage } from './workspace/WorkspacePage';

export function App() {
  const route = matchRoute(usePathname());
  switch (route.name) {
    case 'home':
      return <HomePage />;
    case 'test':
      return <TestPage />;
    case 'workspace':
      return <WorkspacePage key={route.workspaceId} workspaceId={route.workspaceId} />;
    case 'login':
      return <AuthPage key="login" mode="login" />;
    case 'signup':
      return <AuthPage key="signup" mode="signup" />;
    case 'board':
      return <BoardPage key={route.boardId} boardId={route.boardId} />;
    case 'not-found':
      return (
        <main className="shell">
          <h1>Page not found</h1>
          <p>
            <a href="/">Go to the start page</a>
          </p>
        </main>
      );
  }
}
