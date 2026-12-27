"""A private, non-inheritable Windows job owned by a Celery worker."""

from __future__ import annotations

import ctypes as ct
import sys
from ctypes.wintypes import BOOL, DWORD, HANDLE
from time import monotonic, sleep

if sys.platform != "win32":
    raise ImportError("Windows process jobs require Win32")


class _BasicLimits(ct.Structure):
    _fields_ = [
        ("per_process_time", ct.c_int64),
        ("per_job_time", ct.c_int64),
        ("flags", DWORD),
        ("min_working_set", ct.c_size_t),
        ("max_working_set", ct.c_size_t),
        ("active_process_limit", DWORD),
        ("affinity", ct.c_size_t),
        ("priority", DWORD),
        ("scheduling", DWORD),
    ]


class _ExtendedLimits(ct.Structure):
    _fields_ = [
        ("basic", _BasicLimits),
        ("io_counters", ct.c_uint64 * 6),
        ("process_memory", ct.c_size_t),
        ("job_memory", ct.c_size_t),
        ("peak_process_memory", ct.c_size_t),
        ("peak_job_memory", ct.c_size_t),
    ]


class _Accounting(ct.Structure):
    _fields_ = [
        ("times", ct.c_int64 * 4),
        ("faults", DWORD),
        ("total", DWORD),
        ("active", DWORD),
        ("terminated", DWORD),
    ]


_JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1
_JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
_KILL_ON_JOB_CLOSE = 0x2000
_LIMIT_JOB_MEMORY = 0x200
_kernel = ct.WinDLL("kernel32", use_last_error=True)


def _checked(result, func, args):
    if not result:
        raise ct.WinError(ct.get_last_error())
    return result


def _api(name, result, *arguments):
    function = getattr(_kernel, name)
    function.restype = result
    function.argtypes = arguments
    function.errcheck = _checked
    return function


_create = _api("CreateJobObjectW", HANDLE, ct.c_void_p, ct.c_wchar_p)
_set_limits = _api(
    "SetInformationJobObject", BOOL, HANDLE, DWORD, ct.POINTER(_ExtendedLimits), DWORD
)
_query = _api(
    "QueryInformationJobObject",
    BOOL,
    HANDLE,
    DWORD,
    ct.POINTER(_Accounting),
    DWORD,
    ct.POINTER(DWORD),
)
_assign = _api("AssignProcessToJobObject", BOOL, HANDLE, HANDLE)
_terminate = _api("TerminateJobObject", BOOL, HANDLE, DWORD)
_close = _api("CloseHandle", BOOL, HANDLE)


class ProcessJob:
    def __init__(self, process_handle: int, memory_kib: int):
        limits = _ExtendedLimits()
        limits.basic.flags = _KILL_ON_JOB_CLOSE | _LIMIT_JOB_MEMORY
        limits.job_memory = memory_kib * 1024
        self.handle = _create(None, None)
        try:
            _set_limits(
                self.handle,
                _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                ct.byref(limits),
                ct.sizeof(limits),
            )
            _assign(self.handle, process_handle)
        except OSError:
            self.close()
            raise

    def active_process_count(self) -> int:
        info = _Accounting()
        _query(
            self.handle,
            _JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
            ct.byref(info),
            ct.sizeof(info),
            None,
        )
        return int(info.active)

    def stop(self) -> None:
        _terminate(self.handle, 1)
        deadline = monotonic() + 5
        while True:
            if not self.active_process_count():
                return
            if monotonic() >= deadline:
                raise TimeoutError("Windows job still contains live task processes")
            sleep(0.01)

    def close(self) -> None:
        _close(self.handle)
