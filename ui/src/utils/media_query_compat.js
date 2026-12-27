// Safari before 14 only has the deprecated addListener and removeListener.
export function install_media_query_compat(prototype = window.MediaQueryList?.prototype) {
    if (!prototype || prototype.addEventListener) return;
    prototype.addEventListener = function (_type, listener) {
        this.addListener(listener);
    };
    prototype.removeEventListener = function (_type, listener) {
        this.removeListener(listener);
    };
}
