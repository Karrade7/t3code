// Read all four identity fields from the same Darwin kernel snapshot.
#include <dlfcn.h>
#include <errno.h>
#include <libproc.h>
#include <mach/mach.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <unistd.h>

typedef void (*identity_visitor)(void *, int, int, int, int64_t, const char *);

static struct kinfo_proc *read_processes(size_t *count) {
    int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL};
    for (int attempt = 0; attempt < 3; attempt++) {
        size_t len = 0;
        if (sysctl(mib, 3, NULL, &len, NULL, 0) != 0) return NULL;
        len += 32 * sizeof(struct kinfo_proc); // Allow for forks between the two calls.
        struct kinfo_proc *rows = malloc(len);
        if (!rows) return NULL;
        if (sysctl(mib, 3, rows, &len, NULL, 0) == 0) {
            *count = len / sizeof(*rows);
            return rows;
        }
        int error = errno;
        free(rows);
        if (error != ENOMEM) break;
    }
    return NULL;
}

static int64_t process_start_us(const struct kinfo_proc *row) {
    const struct timeval start = row->kp_proc.p_starttime;
    return (int64_t)start.tv_sec * 1000000 + start.tv_usec;
}

int t3_process_identities(void *context, identity_visitor visit) {
    size_t count;
    struct kinfo_proc *rows = read_processes(&count);
    if (!rows) return -1;
    for (size_t i = 0; i < count; i++) {
        struct kinfo_proc *row = &rows[i];
        if (row->kp_proc.p_pid <= 0) continue;
        row->kp_proc.p_comm[sizeof(row->kp_proc.p_comm) - 1] = '\0';
        visit(context, row->kp_proc.p_pid, row->kp_eproc.e_ppid, row->kp_eproc.e_pgid,
              process_start_us(row), row->kp_proc.p_comm);
    }
    free(rows);
    return 0;
}

static const char *skip_string(const char *cursor, const char *end) {
    const char *terminator = memchr(cursor, '\0', end - cursor);
    return terminator ? terminator + 1 : end;
}

static bool has_command_owner(pid_t pid, char *buffer, size_t capacity, const char *owner,
                              const char *const *item_ids, size_t item_count) {
    int mib[] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t length = capacity;
    if (sysctl(mib, 3, buffer, &length, NULL, 0) != 0 || length <= sizeof(int)) return false;
    int argc;
    memcpy(&argc, buffer, sizeof(argc));
    if (argc <= 0) return false;
    const char *end = buffer + length;
    // Darwin returns argc, the executable path, padding, argv, then the environment.
    const char *cursor = skip_string(buffer + sizeof(argc), end);
    while (cursor < end && *cursor == '\0') cursor++;
    for (int i = 0; i < argc && cursor < end; i++) cursor = skip_string(cursor, end);

    const char owner_key[] = "T3CODE_CODEX_APP_SERVER_ID=";
    const char item_key[] = "CODEX_TOOL_CALL_ID=";
    bool owns_launch = false;
    bool owns_item = false;
    while (cursor < end && *cursor) {
        const char *next = skip_string(cursor, end);
        if (next == end) break;
        if (strncmp(cursor, owner_key, sizeof(owner_key) - 1) == 0) {
            owns_launch = strcmp(cursor + sizeof(owner_key) - 1, owner) == 0;
        } else if (strncmp(cursor, item_key, sizeof(item_key) - 1) == 0) {
            for (size_t i = 0; i < item_count; i++) {
                if (strcmp(cursor + sizeof(item_key) - 1, item_ids[i]) == 0) owns_item = true;
            }
        }
        cursor = next;
    }
    return owns_launch && owns_item;
}

static bool read_audit_token(pid_t pid, audit_token_t *token) {
    mach_port_t task = MACH_PORT_NULL;
    if (task_name_for_pid(mach_task_self(), pid, &task) != KERN_SUCCESS) return false;
    mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
    kern_return_t result = task_info(task, TASK_AUDIT_TOKEN, (task_info_t)token, &count);
    mach_port_deallocate(mach_task_self(), task);
    return result == KERN_SUCCESS && count == TASK_AUDIT_TOKEN_COUNT && token->val[5] == (unsigned)pid;
}

// Walk the pre-signal snapshot: a child can start a new session before its parent dies.
static bool in_orphan_tree(const struct kinfo_proc *row, const struct kinfo_proc *rows,
                           size_t count, uid_t uid, int64_t started_at_us) {
    for (size_t depth = 0; depth < count; depth++) {
        pid_t parent = row->kp_eproc.e_ppid;
        if (parent == 1) return true;
        const struct kinfo_proc *ancestor = NULL;
        for (size_t i = 0; i < count; i++) {
            if (rows[i].kp_proc.p_pid == parent) {
                ancestor = &rows[i];
                break;
            }
        }
        if (!ancestor || parent <= 1 || ancestor->kp_eproc.e_ucred.cr_uid != uid ||
            process_start_us(ancestor) < started_at_us) return false;
        row = ancestor;
    }
    return false;
}

int t3_reap_codex_commands(int64_t started_at_us, const char *owner, const char *const *item_ids,
                          size_t item_count) {
    int (*signal_process)(audit_token_t *, int) = dlsym(RTLD_DEFAULT, "proc_signal_with_audittoken");
    if (!signal_process) return -1;
    int argmax;
    size_t len = sizeof(argmax);
    if (sysctlbyname("kern.argmax", &argmax, &len, NULL, 0) != 0 || argmax <= 0) return -1;
    char *arguments = malloc((size_t)argmax);
    if (!arguments) return -1;
    size_t count;
    struct kinfo_proc *rows = read_processes(&count);
    if (!rows) {
        free(arguments);
        return -1;
    }

    uid_t uid = geteuid();
    int result = 0;
    for (size_t i = 0; i < count; i++) {
        const struct kinfo_proc *row = &rows[i];
        pid_t pid = row->kp_proc.p_pid;
        if (pid <= 1 || pid == getpid() || row->kp_eproc.e_ucred.cr_uid != uid ||
            process_start_us(row) < started_at_us) continue;
        // Include members of an orphan's group even if the orphan still parents them.
        bool orphaned = in_orphan_tree(row, rows, count, uid, started_at_us);
        for (size_t j = 0; j < count && !orphaned; j++) {
            orphaned = rows[j].kp_eproc.e_ppid == 1 &&
                       rows[j].kp_eproc.e_pgid == row->kp_eproc.e_pgid &&
                       rows[j].kp_eproc.e_ucred.cr_uid == uid &&
                       process_start_us(&rows[j]) >= started_at_us;
        }
        if (!orphaned) continue;

        audit_token_t token;
        struct proc_bsdinfo info;
        // Acquire the PID version before reading ownership. The kernel validates it again
        // at delivery, including if the process exits and the PID is reused after these reads.
        if (!read_audit_token(pid, &token) || token.val[1] != uid ||
            proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info) ||
            info.pbi_start_tvsec * 1000000 + info.pbi_start_tvusec != (uint64_t)process_start_us(row) ||
            !has_command_owner(pid, arguments, (size_t)argmax, owner, item_ids, item_count)) continue;
        int signal_error = signal_process(&token, SIGKILL);
        if (signal_error != 0 && signal_error != ESRCH) result = -1;
    }
    free(rows);
    free(arguments);
    return result;
}
