#!/bin/bash
set -euo pipefail

# Update the Rust package version and all four Xcode MARKETING_VERSION values.
# Keep this script in the project root, beside Cargo.toml and the Xcode project.

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CARGO_FILE="$PROJECT_DIR/Cargo.toml"
PBXPROJ_FILE="$PROJECT_DIR/Sturdy-Editor.xcodeproj/project.pbxproj"
RELEASE_FILE="$PROJECT_DIR/.github/workflows/release.yml"

for file in "$CARGO_FILE" "$PBXPROJ_FILE" "$RELEASE_FILE"; do
    if [[ ! -f "$file" ]]; then
        printf 'Error: required file not found:\n  %s\n' "$file" >&2
        exit 1
    fi
done

# Refuse to change versions while automatic push releases are disabled.
ruby - "$RELEASE_FILE" <<'RUBY'
release_path = ARGV.fetch(0)
lines = File.readlines(release_path)

# Find the top-level GitHub Actions "on:" key (quoted or unquoted).
on_index = lines.index do |line|
  !line.lstrip.start_with?("#") &&
    line.match?(/\A(?:["']on["']|on):\s*(?:#.*)?(?:\r?\n)?\z/)
end

unless on_index
  abort "Error: could not find the top-level 'on:' section in .github/workflows/release.yml. No files were changed."
end

on_indent = lines[on_index][/\A */].length
push_enabled = false

((on_index + 1)...lines.length).each do |line_index|
  line = lines[line_index]
  next if line.strip.empty? || line.lstrip.start_with?("#")

  indent = line[/\A */].length
  break if indent <= on_indent

  if indent == on_indent + 2 && line.match?(/\A\s*push\s*:/)
    push_enabled = true
    break
  end
end

unless push_enabled
  abort "Error ❌: Uncomment the 'push:' section in .github/workflows/release.yml."
end
RUBY

if [[ ! -t 0 ]]; then
    printf 'Error: run this script in an interactive terminal so you can enter the version.\n' >&2
    exit 1
fi

# Suggest the next version from Cargo.toml [package]: patch+1, rolling 9 -> 0 into minor, then major.
IFS= read -r -d '' SUGGEST_RB <<'RUBY' || true
in_package = false
File.foreach(ARGV.fetch(0)) do |line|
  stripped = line.strip
  if stripped.match?(/\A\[[^\]]+\]\z/)
    in_package = (stripped == "[package]")
    next
  end
  next unless in_package

  if (m = line.match(/\A\s*version\s*=\s*["'](\d+)\.(\d+)\.(\d+)["']/))
    major, minor, patch = m[1..3].map(&:to_i)
    patch += 1
    if patch > 9
      patch = 0
      minor += 1
    end
    if minor > 9
      minor = 0
      major += 1
    end
    puts "#{major}.#{minor}.#{patch}"
    break
  end
end
RUBY
SUGGESTED_VERSION="$(ruby -e "$SUGGEST_RB" "$CARGO_FILE" 2>/dev/null || true)"
SUGGESTED_VERSION="${SUGGESTED_VERSION:-0.0.1}"

printf 'Enter the new project version (example: %s): ' "$SUGGESTED_VERSION"
IFS= read -r NEW_VERSION

if [[ ! "$NEW_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf 'Error: invalid version "%s". Use the format major.minor.patch (for example, %s).\n' "$NEW_VERSION" "$SUGGESTED_VERSION" >&2
    exit 1
fi

ruby - "$CARGO_FILE" "$PBXPROJ_FILE" "$NEW_VERSION" <<'RUBY'
cargo_path, pbxproj_path, new_version = ARGV

cargo = File.binread(cargo_path)
pbxproj = File.binread(pbxproj_path)

# Find version = "..." only inside the [package] table in Cargo.toml.
cargo_lines = cargo.lines
in_package = false
package_version_indexes = []

cargo_lines.each_with_index do |line, index|
  stripped = line.strip

  if stripped.match?(/\A\[[^\]]+\]\z/)
    in_package = (stripped == "[package]")
    next
  end

  package_version_indexes << index if in_package && line.match?(/\A\s*version\s*=/)
end

unless package_version_indexes.length == 1
  abort "Error: expected exactly one version assignment inside [package] in Cargo.toml; found #{package_version_indexes.length}. No files were changed."
end

index = package_version_indexes.first
match = cargo_lines[index].match(/\A(\s*version\s*=\s*)(["'])(.*?)\2(\s*(?:#.*)?)(\r?\n)?\z/)
unless match
  abort "Error: could not parse the [package] version line in Cargo.toml. No files were changed."
end

old_cargo_version = match[3]
cargo_lines[index] = "#{match[1]}\"#{new_version}\"#{match[4]}#{match[5]}"
updated_cargo = cargo_lines.join

# Require exactly four MARKETING_VERSION assignments in project.pbxproj.
pbx_lines = pbxproj.lines
marketing_indexes = []
pbx_lines.each_with_index do |line, line_index|
  marketing_indexes << line_index if line.match?(/\bMARKETING_VERSION\s*=/)
end

unless marketing_indexes.length == 4
  abort "Error: expected exactly four MARKETING_VERSION assignments in project.pbxproj; found #{marketing_indexes.length}. No files were changed."
end

old_xcode_versions = []
marketing_indexes.each do |line_index|
  line = pbx_lines[line_index]
  match = line.match(/\A(\s*MARKETING_VERSION\s*=\s*)[^;\r\n]+(;[^\r\n]*)(\r?\n)?\z/)
  unless match
    abort "Error: could not parse MARKETING_VERSION on line #{line_index + 1} of project.pbxproj. No files were changed."
  end

  old_xcode_versions << line.match(/\A\s*MARKETING_VERSION\s*=\s*([^;\r\n]+)/)[1].strip
  pbx_lines[line_index] = "#{match[1]}#{new_version}#{match[2]}#{match[3]}"
end
updated_pbxproj = pbx_lines.join

# Write each file through a temporary file in the same directory, preserving permissions.
def atomic_write(path, content)
  mode = File.stat(path).mode & 0o777
  temporary_path = "#{path}.tmp.#{$$}"

  begin
    File.open(temporary_path, "wb", mode) do |file|
      file.write(content)
      file.flush
      file.fsync
    end
    File.chmod(mode, temporary_path)
    File.rename(temporary_path, path)
  ensure
    File.delete(temporary_path) if File.exist?(temporary_path)
  end
end

# All validation is complete before either project file is touched.
atomic_write(cargo_path, updated_cargo)
atomic_write(pbxproj_path, updated_pbxproj)

puts "Updated project version to #{new_version}:"
puts "  Cargo.toml [package]: #{old_cargo_version} -> #{new_version}"
old_xcode_versions.each_with_index do |old_version, index|
  puts "  Xcode MARKETING_VERSION ##{index + 1}: #{old_version} -> #{new_version}"
end
RUBY