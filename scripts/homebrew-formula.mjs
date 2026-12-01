const REPOSITORY = "richhaase/bigboard";

export function formula(version, sha256) {
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new Error(`A stable release version is required, not "${version}".`);
  if (!/^[0-9a-f]{64}$/.test(sha256))
    throw new Error("A SHA-256 checksum of the release archive is required.");
  return `class Bigboard < Formula
  desc "Commit activity and contributors across your repositories, in chat and terminal"
  homepage "https://github.com/${REPOSITORY}"
  url "https://github.com/${REPOSITORY}/archive/refs/tags/v${version}.tar.gz"
  sha256 "${sha256}"
  license "MIT"

  depends_on "node"

  def install
    libexec.install "bundle", "skills", "assets"
    (bin/"bigboard").write <<~SH
      #!/bin/bash
      export BIGBOARD_COMMAND="#{opt_bin}/bigboard"
      exec "#{Formula["node"].opt_bin}/node" "#{libexec}/bundle/server.cjs" "$@"
    SH
    chmod 0755, bin/"bigboard"
  end

  def caveats
    <<~EOS
      Run \`bigboard install\` to link BigBoard's skills and register its MCP
      server with Claude Code and Codex. Run it again after each upgrade.
    EOS
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/bigboard --version").strip
  end
end
`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [version, sha256] = process.argv.slice(2);
  try {
    process.stdout.write(formula(version ?? "", sha256 ?? ""));
  } catch (error) {
    process.stderr.write(`${error.message}\nUsage: homebrew-formula.mjs VERSION SHA256\n`);
    process.exitCode = 2;
  }
}
