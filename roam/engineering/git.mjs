export const validate = ['bash', 'test.sh'];
export function seed(target) {
  return target
    .run(
      'bash',
      '-ec',
      `cd /work
    git init -q -b main
    git config user.name Fixture
    git config user.email fixture@example.invalid
    printf '%s\\n' 'double() { echo $(( $1 + 1 )); }' > double.sh
    printf '%s\\n' 'set -e' 'source ./double.sh' 'check() { if [[ $(double "$1") != "$2" ]]; then echo "FAIL input=$1"; exit 1; fi; echo "PASS input=$1"; }' 'check 3 6' > test.sh
    git add .
    GIT_AUTHOR_DATE=2020-01-01T00:00:00Z GIT_COMMITTER_DATE=2020-01-01T00:00:00Z git commit -qm Base
    git clone -q --bare . /home/pilot/origin.git
    git remote add origin /home/pilot/origin.git
    git rev-parse HEAD`,
    )
    .trim();
}
export const inspect = 'pwd; cat ~/witness; echo; bash test.sh';
export const repair = `set -e; printf '%s\\n' 'double() { echo $(( $1 * 2 )); }' > double.sh; echo 'check -2 -4' >> test.sh; bash test.sh; git commit -am Repair; git diff HEAD^ HEAD`;
