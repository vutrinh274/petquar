//! Native extension: extract Parquet file metadata (footer only, no row data)
//! using the `parquet` crate (apache/arrow-rs) and hand it back to Python as JSON.

use std::fs::File;
use std::io::{Seek, SeekFrom};

use parquet::file::page_index::index::Index;
use parquet::file::page_index::offset_index::OffsetIndexMetaData;
use parquet::file::reader::{FileReader, SerializedFileReader};
use parquet::file::serialized_reader::ReadOptionsBuilder;
use parquet::file::statistics::Statistics;
use parquet::basic::{Encoding as BasicEncoding, PageType as BasicPageType};
use parquet::format::PageHeader;
use parquet::schema::types::Type as SchemaType;
use parquet::thrift::TSerializable;
use pyo3::exceptions::PyIOError;
use pyo3::prelude::*;
use serde_json::{json, Map, Value};
use thrift::protocol::TCompactInputProtocol;

fn schema_node_to_json(t: &SchemaType, is_root: bool) -> Value {
    let info = t.get_basic_info();
    let mut node = Map::new();
    node.insert("name".into(), json!(info.name()));
    // The root schema node has no repetition (it isn't itself a field).
    node.insert(
        "repetition".into(),
        json!(if is_root { String::new() } else { info.repetition().to_string() }),
    );

    if t.is_primitive() {
        let basic = t.get_physical_type();
        node.insert("kind".into(), json!("primitive"));
        node.insert("physical_type".into(), json!(basic.to_string()));
        if let Some(lt) = info.logical_type() {
            node.insert("logical_type".into(), json!(format!("{:?}", lt)));
        }
        if info.converted_type() != parquet::basic::ConvertedType::NONE {
            node.insert(
                "converted_type".into(),
                json!(info.converted_type().to_string()),
            );
        }
    } else {
        node.insert("kind".into(), json!("group"));
        let children: Vec<Value> = t
            .get_fields()
            .iter()
            .map(|f| schema_node_to_json(f, false))
            .collect();
        node.insert("fields".into(), Value::Array(children));
    }

    Value::Object(node)
}

fn statistics_to_json(stats: &Statistics) -> Value {
    let mut obj = Map::new();
    obj.insert("null_count".into(), json!(stats.null_count_opt()));
    obj.insert("distinct_count".into(), json!(stats.distinct_count_opt()));
    obj.insert("is_min_max_deprecated".into(), json!(stats.is_min_max_deprecated()));
    if stats.min_is_exact() {
        obj.insert("min".into(), json!(format!("{:?}", stats)));
    }
    // Statistics' Debug output already contains min/max; expose a readable summary too.
    obj.insert("summary".into(), json!(format!("{}", stats)));
    Value::Object(obj)
}

/// Per-page (min, max, null_count) triples extracted from a column's page index,
/// regardless of the column's physical type.
/// Byte arrays print as UTF-8 when possible (strings are the common case);
/// otherwise a short hex preview, since raw `Debug` bytes aren't readable.
fn byte_array_display(bytes: &parquet::data_type::ByteArray) -> String {
    match bytes.as_utf8() {
        Ok(s) => s.to_string(),
        Err(_) => {
            let hex: String = bytes.data().iter().take(16).map(|b| format!("{b:02x}")).collect();
            if bytes.len() > 16 {
                format!("0x{hex}…")
            } else {
                format!("0x{hex}")
            }
        }
    }
}

fn page_index_stats(index: Option<&Index>) -> Vec<(Option<String>, Option<String>, Option<i64>)> {
    macro_rules! native_pages {
        ($ni:expr) => {
            $ni.indexes
                .iter()
                .map(|p| {
                    (
                        p.min.as_ref().map(|v| format!("{}", v)),
                        p.max.as_ref().map(|v| format!("{}", v)),
                        p.null_count,
                    )
                })
                .collect()
        };
    }
    macro_rules! byte_array_pages {
        ($ni:expr) => {
            $ni.indexes
                .iter()
                .map(|p| {
                    (
                        p.min.as_ref().map(|v| byte_array_display(v)),
                        p.max.as_ref().map(|v| byte_array_display(v)),
                        p.null_count,
                    )
                })
                .collect()
        };
    }
    match index {
        Some(Index::BOOLEAN(ni)) => native_pages!(ni),
        Some(Index::INT32(ni)) => native_pages!(ni),
        Some(Index::INT64(ni)) => native_pages!(ni),
        Some(Index::INT96(ni)) => native_pages!(ni),
        Some(Index::FLOAT(ni)) => native_pages!(ni),
        Some(Index::DOUBLE(ni)) => native_pages!(ni),
        Some(Index::BYTE_ARRAY(ni)) => byte_array_pages!(ni),
        Some(Index::FIXED_LEN_BYTE_ARRAY(ni)) => ni
            .indexes
            .iter()
            .map(|p| {
                (
                    p.min.as_ref().map(|v| byte_array_display(&(**v).clone())),
                    p.max.as_ref().map(|v| byte_array_display(&(**v).clone())),
                    p.null_count,
                )
            })
            .collect(),
        Some(Index::NONE) | None => Vec::new(),
    }
}

/// Build the per-page breakdown for one column chunk by combining its offset
/// index (byte location/size + first row of each page) with its column index
/// (per-page min/max/null_count), when the file was written with a page index.
fn pages_to_json(row_group_num_rows: i64, column_index: Option<&Index>, offset_index: Option<&OffsetIndexMetaData>) -> Value {
    let Some(offset_index) = offset_index else {
        return Value::Null;
    };
    let locations = &offset_index.page_locations;
    let stats = page_index_stats(column_index);

    let pages: Vec<Value> = locations
        .iter()
        .enumerate()
        .map(|(i, loc)| {
            let next_first_row = locations
                .get(i + 1)
                .map(|l| l.first_row_index)
                .unwrap_or(row_group_num_rows);
            let (min, max, null_count) = stats.get(i).cloned().unwrap_or((None, None, None));
            json!({
                "index": i,
                "offset": loc.offset,
                "compressed_size": loc.compressed_page_size,
                "first_row_index": loc.first_row_index,
                "num_rows": next_first_row - loc.first_row_index,
                "min": min,
                "max": max,
                "null_count": null_count,
            })
        })
        .collect();

    Value::Array(pages)
}

fn read_metadata_json(path: &str) -> Result<Value, String> {
    let file = File::open(path).map_err(|e| format!("failed to open {path}: {e}"))?;
    let file_size = file
        .metadata()
        .map_err(|e| format!("failed to stat {path}: {e}"))?
        .len();

    let options = ReadOptionsBuilder::new().with_page_index().build();
    let reader = SerializedFileReader::new_with_options(file, options)
        .map_err(|e| format!("failed to read parquet footer: {e}"))?;

    let metadata = reader.metadata();
    let file_meta = metadata.file_metadata();

    let schema_json = schema_node_to_json(file_meta.schema(), true);
    let column_index = metadata.column_index();
    let offset_index = metadata.offset_index();

    let row_groups: Vec<Value> = metadata
        .row_groups()
        .iter()
        .enumerate()
        .map(|(rg_idx, rg)| {
            let columns: Vec<Value> = rg
                .columns()
                .iter()
                .enumerate()
                .map(|(col_idx, col)| {
                    let mut c = Map::new();
                    c.insert("path".into(), json!(col.column_path().string()));
                    c.insert("physical_type".into(), json!(col.column_type().to_string()));
                    c.insert("compression".into(), json!(col.compression().to_string()));
                    c.insert(
                        "encodings".into(),
                        json!(col
                            .encodings()
                            .iter()
                            .map(|e| e.to_string())
                            .collect::<Vec<_>>()),
                    );
                    c.insert("num_values".into(), json!(col.num_values()));
                    c.insert("compressed_size".into(), json!(col.compressed_size()));
                    c.insert("uncompressed_size".into(), json!(col.uncompressed_size()));
                    c.insert(
                        "compression_ratio".into(),
                        json!(if col.compressed_size() > 0 {
                            col.uncompressed_size() as f64 / col.compressed_size() as f64
                        } else {
                            0.0
                        }),
                    );
                    c.insert(
                        "has_bloom_filter".into(),
                        json!(col.bloom_filter_offset().is_some()),
                    );
                    c.insert(
                        "has_column_index".into(),
                        json!(col.column_index_offset().is_some()),
                    );
                    c.insert(
                        "has_offset_index".into(),
                        json!(col.offset_index_offset().is_some()),
                    );
                    c.insert("data_page_offset".into(), json!(col.data_page_offset()));
                    c.insert(
                        "dictionary_page_offset".into(),
                        json!(col.dictionary_page_offset()),
                    );
                    if let Some(stats) = col.statistics() {
                        c.insert("statistics".into(), statistics_to_json(stats));
                    } else {
                        c.insert("statistics".into(), Value::Null);
                    }

                    let ci = column_index
                        .and_then(|ci| ci.get(rg_idx))
                        .and_then(|cols| cols.get(col_idx));
                    let oi = offset_index
                        .and_then(|oi| oi.get(rg_idx))
                        .and_then(|cols| cols.get(col_idx));
                    c.insert("pages".into(), pages_to_json(rg.num_rows(), ci, oi));

                    Value::Object(c)
                })
                .collect();

            json!({
                "index": rg_idx,
                "num_rows": rg.num_rows(),
                // total_byte_size is the *uncompressed* size (per the Parquet
                // format spec) -- not what's actually on disk. compressed_size
                // sums each column chunk's real compressed bytes instead.
                "total_byte_size": rg.total_byte_size(),
                "total_compressed_size": rg.compressed_size(),
                "columns": columns,
            })
        })
        .collect();

    let mut kv_meta = Map::new();
    if let Some(kvs) = file_meta.key_value_metadata() {
        for kv in kvs {
            kv_meta.insert(
                kv.key.clone(),
                json!(kv.value.clone().unwrap_or_default()),
            );
        }
    }

    Ok(json!({
        "path": path,
        "file_size": file_size,
        "num_rows": file_meta.num_rows(),
        "num_row_groups": metadata.num_row_groups(),
        "created_by": file_meta.created_by(),
        "version": file_meta.version(),
        "key_value_metadata": Value::Object(kv_meta),
        "schema": schema_json,
        "row_groups": row_groups,
    }))
}

/// Read and parse a single page's Thrift-encoded header at `offset` (as given
/// by that page's OffsetIndex entry). This seeks into the file body -- unlike
/// everything else petquar reads -- but only parses the small header prefix,
/// never the (possibly compressed, possibly much larger) page data after it.
/// The raw Thrift `format::PageType`/`format::Encoding` are bare i32 newtypes
/// with a numeric Debug output; convert through `basic::` for a readable name.
fn page_type_str(t: parquet::format::PageType) -> String {
    BasicPageType::try_from(t).map(|p| p.to_string()).unwrap_or_else(|_| format!("{t:?}"))
}
fn encoding_str(e: parquet::format::Encoding) -> String {
    BasicEncoding::try_from(e).map(|p| p.to_string()).unwrap_or_else(|_| format!("{e:?}"))
}

/// Seek to `offset` and parse the Thrift-encoded page header there, returning
/// the header plus how many bytes it took up (offset -> start of page data).
/// Shared by the single-page lookup and the sequential page-walk below.
fn parse_page_header_at(file: &mut File, offset: i64) -> Result<(PageHeader, i64), String> {
    file.seek(SeekFrom::Start(offset as u64))
        .map_err(|e| format!("failed to seek to {offset}: {e}"))?;

    let mut protocol = TCompactInputProtocol::new(&mut *file);
    let header = PageHeader::read_from_in_protocol(&mut protocol)
        .map_err(|e| format!("failed to parse page header at {offset}: {e}"))?;

    let header_size = file
        .stream_position()
        .map(|pos| pos as i64 - offset)
        .unwrap_or(0);
    Ok((header, header_size))
}

fn read_page_header_json(path: &str, offset: i64) -> Result<Value, String> {
    let mut file = File::open(path).map_err(|e| format!("failed to open {path}: {e}"))?;
    let (header, header_size) = parse_page_header_at(&mut file, offset)?;

    let mut obj = Map::new();
    obj.insert("page_type".into(), json!(page_type_str(header.type_)));
    obj.insert("uncompressed_page_size".into(), json!(header.uncompressed_page_size));
    obj.insert("compressed_page_size".into(), json!(header.compressed_page_size));
    obj.insert("crc".into(), json!(header.crc));
    obj.insert("header_size".into(), json!(header_size));

    if let Some(dph) = &header.data_page_header {
        obj.insert("num_values".into(), json!(dph.num_values));
        obj.insert("encoding".into(), json!(encoding_str(dph.encoding)));
        obj.insert(
            "definition_level_encoding".into(),
            json!(encoding_str(dph.definition_level_encoding)),
        );
        obj.insert(
            "repetition_level_encoding".into(),
            json!(encoding_str(dph.repetition_level_encoding)),
        );
    }
    if let Some(dph) = &header.data_page_header_v2 {
        obj.insert("num_values".into(), json!(dph.num_values));
        obj.insert("num_nulls".into(), json!(dph.num_nulls));
        obj.insert("num_rows".into(), json!(dph.num_rows));
        obj.insert("encoding".into(), json!(encoding_str(dph.encoding)));
        obj.insert(
            "definition_levels_byte_length".into(),
            json!(dph.definition_levels_byte_length),
        );
        obj.insert(
            "repetition_levels_byte_length".into(),
            json!(dph.repetition_levels_byte_length),
        );
        obj.insert("is_compressed".into(), json!(dph.is_compressed));
    }
    if let Some(dph) = &header.dictionary_page_header {
        obj.insert("num_values".into(), json!(dph.num_values));
        obj.insert("encoding".into(), json!(encoding_str(dph.encoding)));
        obj.insert("is_sorted".into(), json!(dph.is_sorted));
    }

    Ok(Value::Object(obj))
}

/// Reconstruct a column chunk's page list by walking its page headers
/// sequentially, for files written without a page index (ColumnIndex /
/// OffsetIndex are both optional -- many writers skip them). Each page
/// header states its own compressed size, so a header at `offset` tells us
/// exactly where the next one starts; only the small header prefixes are
/// read, never the (possibly large) page bodies in between. Bounded by
/// `total_compressed_size` (the column chunk's total, from ColumnMetaData)
/// so a corrupt/truncated file can't spin this into an unbounded loop.
fn walk_pages_json(path: &str, start_offset: i64, total_compressed_size: i64) -> Result<Value, String> {
    let mut file = File::open(path).map_err(|e| format!("failed to open {path}: {e}"))?;
    let end_offset = start_offset + total_compressed_size;

    let mut pages = Vec::new();
    let mut offset = start_offset;
    let mut index = 0;
    // Sanity cap: a column chunk with more "pages" than this is almost
    // certainly a mis-parsed offset rather than a real file.
    while offset < end_offset && index < 200_000 {
        let (header, header_size) = parse_page_header_at(&mut file, offset)?;
        let compressed_size = header.compressed_page_size as i64;
        if compressed_size < 0 || header_size <= 0 {
            break; // malformed header; stop rather than looping forever
        }

        let num_values = header
            .data_page_header
            .as_ref()
            .map(|d| d.num_values)
            .or_else(|| header.data_page_header_v2.as_ref().map(|d| d.num_values))
            .or_else(|| header.dictionary_page_header.as_ref().map(|d| d.num_values));
        let encoding = header
            .data_page_header
            .as_ref()
            .map(|d| d.encoding)
            .or_else(|| header.data_page_header_v2.as_ref().map(|d| d.encoding))
            .or_else(|| header.dictionary_page_header.as_ref().map(|d| d.encoding));

        pages.push(json!({
            "index": index,
            "offset": offset,
            "compressed_size": compressed_size,
            "page_type": page_type_str(header.type_),
            "num_values": num_values,
            "encoding": encoding.map(encoding_str),
        }));

        offset += header_size + compressed_size;
        index += 1;
    }

    Ok(json!({ "pages": pages }))
}

/// Read Parquet footer metadata for `path` and return it as a JSON string.
#[pyfunction]
fn read_metadata(path: &str) -> PyResult<String> {
    let value = read_metadata_json(path).map_err(PyIOError::new_err)?;
    serde_json::to_string(&value)
        .map_err(|e| PyIOError::new_err(format!("failed to serialize metadata: {e}")))
}

/// Read a single page's header (type, encoding, sizes, num values) given the
/// byte offset from that page's OffsetIndex entry. Returns JSON.
#[pyfunction]
fn read_page_header(path: &str, offset: i64) -> PyResult<String> {
    let value = read_page_header_json(path, offset).map_err(PyIOError::new_err)?;
    serde_json::to_string(&value)
        .map_err(|e| PyIOError::new_err(format!("failed to serialize page header: {e}")))
}

/// Reconstruct a column chunk's pages by walking page headers sequentially,
/// starting at `start_offset` (its dictionary or data page offset) for
/// `total_compressed_size` bytes. Used as a fallback when the file has no
/// column/offset index to read pages from directly. Returns JSON.
#[pyfunction]
fn walk_pages(path: &str, start_offset: i64, total_compressed_size: i64) -> PyResult<String> {
    let value = walk_pages_json(path, start_offset, total_compressed_size).map_err(PyIOError::new_err)?;
    serde_json::to_string(&value)
        .map_err(|e| PyIOError::new_err(format!("failed to serialize walked pages: {e}")))
}

#[pymodule]
fn _native(_py: Python<'_>, m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(read_metadata, m)?)?;
    m.add_function(wrap_pyfunction!(read_page_header, m)?)?;
    m.add_function(wrap_pyfunction!(walk_pages, m)?)?;
    Ok(())
}
