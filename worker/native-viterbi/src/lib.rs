//! Opt-in trial of the window kernel in worker/book_align.py. No worker imports this module.
use numpy::{IntoPyArray, PyArray1, PyReadonlyArray1, PyReadonlyArray2, PyUntypedArrayMethods};
use pyo3::exceptions::{PyMemoryError, PyValueError};
use pyo3::prelude::*;

const NEG: f64 = -1e30;
type Path<'py> = (usize, Bound<'py, PyArray1<i64>>, Bound<'py, PyArray1<i64>>);

/// Token and following blank share a nibble (two bits for the token and one for
/// the blank). A junction needs two bits, including the within-frame skip arc.
struct Trace {
    bytes: Vec<u8>,
    stride: usize,
    junction_offset: usize,
}

impl Trace {
    fn new(frames: usize, tokens: usize, sentences: usize) -> PyResult<Self> {
        let junction_offset = tokens.div_ceil(2);
        let stride = junction_offset + (sentences + 1).div_ceil(4);
        let size = stride
            .checked_mul(frames)
            .ok_or_else(|| PyMemoryError::new_err("trace length overflow"))?;
        Ok(Self {
            bytes: filled(size, 0)?,
            stride,
            junction_offset,
        })
    }

    fn backtrace(
        &self,
        mut index: usize,
        first: &[i64],
        last: &[i64],
    ) -> PyResult<(Vec<i64>, Vec<i64>)> {
        enum State {
            Token,
            Blank,
            Junction,
        }
        let mut state = State::Junction;
        let mut starts = filled(first.len(), -1i64)?;
        let mut ends = filled(first.len(), -1i64)?;
        for (t, row) in self.bytes.chunks_exact(self.stride).enumerate().rev() {
            match state {
                State::Junction => loop {
                    let b = (row[self.junction_offset + index / 4] >> ((index % 4) * 2)) & 3;
                    if b == 3 {
                        index -= 1;
                        continue;
                    }
                    if b != 0 {
                        state = if b == 1 { State::Token } else { State::Blank };
                        index = last[index - 1] as usize - 1;
                    }
                    break;
                },
                State::Blank => {
                    if row[index / 2] & (4 << ((index % 2) * 4)) != 0 {
                        state = State::Token;
                    }
                }
                State::Token => {
                    let k = last.partition_point(|&end| end <= index as i64);
                    if ends[k] < 0 {
                        ends[k] = t as i64 + 1;
                    }
                    starts[k] = t as i64;
                    let b = (row[index / 2] >> ((index % 2) * 4)) & 3;
                    match b {
                        1 if index == first[k] as usize => {
                            state = State::Junction;
                            index = k;
                        }
                        1 => {
                            state = State::Blank;
                            index -= 1;
                        }
                        2 => index -= 1,
                        _ => {}
                    }
                }
            }
        }
        Ok((starts, ends))
    }
}

fn filled<T: Clone>(size: usize, value: T) -> PyResult<Vec<T>> {
    let mut values = Vec::new();
    values
        .try_reserve_exact(size)
        .map_err(|_| PyMemoryError::new_err("cannot allocate Viterbi workspace"))?;
    values.resize(size, value);
    Ok(values)
}

/// A single contiguous window, in the same dtypes as book_align.viterbi.
/// The GIL stays held for these borrowed inputs. All scores are accumulated in f64.
#[pyfunction]
#[pyo3(signature=(em, tok, first, last, blank, sep, delta, skip, force_end=false))]
fn viterbi<'py>(
    py: Python<'py>,
    em: PyReadonlyArray2<'py, f32>,
    tok: PyReadonlyArray1<'py, i32>,
    first: PyReadonlyArray1<'py, i64>,
    last: PyReadonlyArray1<'py, i64>,
    blank: usize,
    sep: usize,
    delta: f64,
    skip: PyReadonlyArray1<'py, f64>,
    force_end: bool,
) -> PyResult<Path<'py>> {
    let frames = em.shape()[0];
    let vocab = em.shape()[1];
    if !em.is_c_contiguous() || blank >= vocab || sep >= vocab {
        return Err(PyValueError::new_err(
            "expected row-major emissions with valid blank and separator indices",
        ));
    }
    let em = em.as_slice()?;
    let tok = tok.as_slice()?;
    let first = first.as_slice()?;
    let last = last.as_slice()?;
    let skip = skip.as_slice()?;
    let n = tok.len();
    let count = first.len();
    if last.len() != count
        || skip.len() != count
        || tok.iter().any(|&v| v < 0 || v as usize >= vocab)
    {
        return Err(PyValueError::new_err("invalid graph size or token index"));
    }
    let mut boundary = 0;
    for (&start, &end) in first.iter().zip(last) {
        if start != boundary || end < start || end as usize > n {
            return Err(PyValueError::new_err("invalid sentence boundaries"));
        }
        boundary = end;
    }
    if boundary as usize != n {
        return Err(PyValueError::new_err("unassigned tokens"));
    }

    let mut trace = Trace::new(frames, n, count)?;
    let mut tokens = filled(n, NEG)?;
    let mut blanks = filled(n, NEG)?;
    let mut junctions = filled(count + 1, NEG)?;
    let mut next_tokens = filled(n, NEG)?;
    let mut next_blanks = filled(n, NEG)?;
    let mut next_junctions = filled(count + 1, NEG)?;

    for (t, e) in em.chunks_exact(vocab).enumerate() {
        let row = &mut trace.bytes[t * trace.stride..(t + 1) * trace.stride];
        let (tb, jb) = row.split_at_mut(trace.junction_offset);
        let best = e.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        let junction_score = f64::from(e[blank].max(e[sep])).max(f64::from(best) - delta);

        // Strict comparisons preserve the reference kernel's tie order. At t=0
        // only the first sentence can start, even if it has no tokens.
        for k in 0..count {
            let start = first[k] as usize;
            for j in start..last[k] as usize {
                let mut s = tokens[j];
                let mut b = 0;
                let entry = if j == start {
                    junctions[k]
                } else {
                    blanks[j - 1]
                };
                if entry > s {
                    s = entry;
                    b = 1;
                }
                if j > start && tok[j - 1] != tok[j] && tokens[j - 1] > s {
                    s = tokens[j - 1];
                    b = 2;
                }
                if t == 0 && k == 0 && j == start {
                    s = 0.0;
                    b = 1;
                }
                next_tokens[j] = s + f64::from(e[tok[j] as usize]);
                let mut blank_score = blanks[j];
                if tokens[j] > blank_score {
                    blank_score = tokens[j];
                    b |= 4;
                }
                next_blanks[j] = blank_score + f64::from(e[blank]);
                tb[j / 2] |= b << ((j % 2) * 4);
            }
        }
        for k in 0..=count {
            let mut s = if t == 0 && k == 0 { 0.0 } else { junctions[k] };
            let mut b = 0;
            if k > 0 && last[k - 1] > first[k - 1] {
                let j = last[k - 1] as usize - 1;
                if tokens[j] > s {
                    s = tokens[j];
                    b = 1;
                }
                if blanks[j] > s {
                    s = blanks[j];
                    b = 2;
                }
            }
            s += junction_score;
            if k > 0 {
                let skipped = next_junctions[k - 1] - skip[k - 1];
                if skipped > s {
                    s = skipped;
                    b = 3;
                }
            }
            next_junctions[k] = s;
            jb[k / 4] |= b << ((k % 4) * 2);
        }
        std::mem::swap(&mut tokens, &mut next_tokens);
        std::mem::swap(&mut blanks, &mut next_blanks);
        std::mem::swap(&mut junctions, &mut next_junctions);
    }
    let mut end = 0;
    for k in 1..=count {
        if junctions[k] > junctions[end] {
            end = k;
        }
    }
    if force_end {
        end = count;
    }
    let (starts, ends) = trace.backtrace(end, first, last)?;
    Ok((end, starts.into_pyarray(py), ends.into_pyarray(py)))
}

#[pymodule]
fn sonder_viterbi(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_function(wrap_pyfunction!(viterbi, module)?)?;
    Ok(())
}
