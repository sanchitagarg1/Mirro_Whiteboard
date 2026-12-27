import { LogoMark } from './icons';
import { ThemeToggle } from './ThemeToggle';

/**
 * The slim bar on the pages around the board (start, test, workspace, sign-in): the brand, linking home, and the
 * theme toggle. The sign-in pages show the brand above their card instead.
 */
export function PageHeader({ brand = true }: { brand?: boolean }) {
  return (
    <header className="page-header">
      {brand ? (
        <a className="page-brand" href="/">
          <LogoMark />
          <span>Mirro</span>
        </a>
      ) : (
        <span />
      )}
      <ThemeToggle />
    </header>
  );
}
