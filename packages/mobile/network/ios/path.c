#include <Network/Network.h>
#include "_cgo_export.h"

static nw_path_monitor_t monitor;

// A change of interface can leave WebKit continuously "online".
void watchPath(unsigned long long generation) {
    monitor = nw_path_monitor_create();
    nw_path_monitor_set_queue(monitor, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
    nw_path_monitor_set_update_handler(monitor, ^(nw_path_t path) {
        unimuxPathChanged(generation);
    });
    nw_path_monitor_start(monitor);
}

void stopWatchingPath(void) {
    nw_path_monitor_cancel(monitor);
    nw_release(monitor);
    monitor = NULL;
}
