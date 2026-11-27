#!/usr/bin/env sh

echo "🔧 Installing native git hooks..."

# Create symlinks to hooks instead of copying
# This allows hook updates without reinstalling
ln -sf ../../scripts/git-hooks/pre-commit .git/hooks/pre-commit
echo "✅ Installed pre-commit hook (symlink)"

ln -sf ../../scripts/git-hooks/post-commit .git/hooks/post-commit
echo "✅ Installed post-commit hook (symlink)"

echo "✅ Git hooks installed successfully!"
