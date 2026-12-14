/** Module-local constructors for the PDF viewer on earlier WebViews. */
export const PreviewMap: MapConstructor =
  "getOrInsertComputed" in Map.prototype && "getOrInsert" in Map.prototype
    ? Map
    : class<K, V> extends Map<K, V> {
        getOrInsert(key: K, value: V): V {
          if (this.has(key)) return this.get(key)!;
          this.set(key, value);
          return value;
        }

        getOrInsertComputed(key: K, create: (key: K) => V): V {
          if (this.has(key)) return this.get(key)!;
          const value = create(key);
          this.set(key, value);
          return value;
        }
      };

export const PreviewWeakMap: WeakMapConstructor =
  "getOrInsertComputed" in WeakMap.prototype && "getOrInsert" in WeakMap.prototype
    ? WeakMap
    : class<K extends WeakKey, V> extends WeakMap<K, V> {
        getOrInsert(key: K, value: V): V {
          if (this.has(key)) return this.get(key)!;
          this.set(key, value);
          return value;
        }

        getOrInsertComputed(key: K, create: (key: K) => V): V {
          if (this.has(key)) return this.get(key)!;
          const value = create(key);
          this.set(key, value);
          return value;
        }
      };
