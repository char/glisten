#!/usr/bin/env bash
# A quoted delimiter naming a language injects it into the literal body.
python3 - "$@" <<'PY'
import sys
print(sys.argv[1:], "$HOME stays literal")
PY

# Several bodies on one line, each in its own language or none.
psql --quiet <<"SQL" >report.txt <<EOF
select name from users where id = 1;
SQL
Generated for $USER on $(date +%F).
EOF

# Stripped tabs stay with the shell, so the JSON sees clean lines.
if true; then
	jq . <<-'json'
	{"enabled": true, "retries": 3}
	json
fi

config=$(cat <<'yaml'
retries: 3
yaml
)

# A LANG_ prefix also names one.
node <<'LANG_JS'
console.log(`${process.argv.length} arguments`);
LANG_JS
cc -x c - <<"LANG_C"
int main(void) { return 0; }
LANG_C
cc -x c - <<'C'
int main(void) { return 1; }
C

# Unquoted bodies expand, unknown names stay strings, and a concatenated word
# is not a language name.
cat <<SQL
select '$table';
SQL
cat <<'EOF'
plain text
EOF
cat <<'PY'X
print("not python")
PYX
